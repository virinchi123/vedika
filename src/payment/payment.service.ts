import { createHash } from "node:crypto";

import type {
  PaymentGetPayload,
  PaymentSelect,
} from "../generated/prisma/models/Payment.js";
import { Prisma } from "../generated/prisma/client.js";
import type { PaymentMode, PaymentPurpose } from "../generated/prisma/enums.js";
import { HttpError } from "../auth/http-error.js";
import {
  buildCreatedAtDescCursorOrderBy,
  buildCreatedAtDescCursorWhere,
  buildCursorPage,
  getCreatedAtCursor,
  type CreatedAtCursor,
  type CursorListResult,
  type CursorPageParams,
} from "../lib/listing.js";
import { prisma } from "../lib/prisma.js";
import { DECIMAL_10_2_MAX_STRING } from "../lib/money.js";
import { authorizeClassifiedPaymentWrite } from "./payment-writer-version.js";

const paymentSelect = {
  id: true,
  createdAt: true,
  updatedAt: true,
  mode: true,
  purpose: true,
  amount: true,
  date: true,
  serviceId: true,
  paymentProofFileId: true,
  paymentProofFile: {
    select: { id: true, gcsPath: true, extension: true, originalName: true },
  },
} satisfies PaymentSelect;

type PaymentRecord = PaymentGetPayload<{
  select: typeof paymentSelect;
}>;

export type PaymentPayload = {
  mode: PaymentMode;
  purpose: PaymentPurpose;
  amount: Prisma.Decimal;
  date: Date;
  serviceId: string;
  paymentProofFileId: string | null;
};
export type UpdatePaymentInput = PaymentPayload & {
  expectedUpdatedAt: Date;
};

export type PaymentResponse = Omit<PaymentRecord, "amount" | "date"> & {
  amount: string;
  date: string;
};
export type CreatePaymentResult = {
  payment: PaymentResponse;
  idempotencyReplay: boolean;
};
type FinancialPaymentFields = Omit<PaymentPayload, "serviceId">;
export type ServiceFinancialBatchInput = {
  expectedServiceUpdatedAt: Date;
  serviceTerms: {
    contractedAmount?: Prisma.Decimal | null;
    grossCommission?: Prisma.Decimal | null;
    deduction?: Prisma.Decimal | null;
  };
  paymentUpdates: Array<{
    paymentId: string;
    expectedUpdatedAt: Date;
    payment: FinancialPaymentFields;
  }>;
  paymentCreates: Array<{
    idempotencyKey: string;
    payment: Omit<FinancialPaymentFields, "paymentProofFileId">;
    paymentProof: {
      gcsPath: string;
      extension: string;
      originalName: string | null;
    } | null;
  }>;
};
type FinancialTransactionServiceResponse = {
  id: string;
  createdAt: Date;
  updatedAt: Date;
  serviceProviderId: string;
  eventBookingId: string;
  contractedAmount: string | null;
  customerPaidAmount: string | null;
  grossCommission: string | null;
  deduction: string | null;
  commissionPaidAmount: string | null;
  invoiceFileId: string | null;
};
export type ServiceFinancialBatchResult = {
  service: FinancialTransactionServiceResponse;
  updatedPayments: PaymentResponse[];
  createdPayments: PaymentResponse[];
  idempotencyReplay: boolean;
};

export type PaymentListCursor = CreatedAtCursor;
export type ListPaymentsInput = CursorPageParams<PaymentListCursor> & {
  serviceId: string | null;
  purpose: PaymentPurpose | null;
};
export type ListPaymentsResponse = CursorListResult<PaymentResponse>;

const paymentNotFoundError = () => new HttpError(404, "Payment not found.");
const serviceNotFoundError = () => new HttpError(404, "Service not found.");
const fileNotFoundError = () => new HttpError(404, "File not found.");
const proofBookingMismatchError = () => new HttpError(
  409,
  "Payment proof file must belong to the same event booking as the service.",
);
const idempotencyPayloadConflictError = () => new HttpError(
  409,
  "Idempotency-Key has already been used with a different payment payload.",
);
const legacyPaymentRequiresClassificationError = () => new HttpError(
  409,
  "This migrated payment must be classified as CUSTOMER_RECEIPT or COMMISSION_PAYOUT before its amount, service, or deletion can change.",
);
const paymentChangedError = () =>
  new HttpError(409, "Payment changed. Reload and retry.");
const serviceChangedError = () =>
  new HttpError(409, "Service changed. Reload and retry.");
const financialIdempotencyConflictError = () => new HttpError(
  409,
  "Idempotency-Key has already been used with a different financial batch payload.",
);

const isForeignKeyError = (error: unknown): boolean => {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003";
};

const isUniqueConstraintError = (error: unknown): boolean => {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
};

const serializeAmount = (value: Prisma.Decimal): string => {
  return value.toFixed(2);
};
const serializeOptionalAmount = (value: Prisma.Decimal | null): string | null =>
  value === null ? null : value.toFixed(2);

const serializeDate = (value: Date): string => {
  return value.toISOString().slice(0, 10);
};

const serializePayment = (payment: PaymentRecord): PaymentResponse => {
  return {
    ...payment,
    amount: serializeAmount(payment.amount),
    date: serializeDate(payment.date),
  };
};

const paymentSnapshot = (payment: PaymentRecord): Prisma.InputJsonValue => {
  return JSON.parse(JSON.stringify(serializePayment(payment))) as Prisma.InputJsonValue;
};

const paymentFromSnapshot = (value: Prisma.JsonValue): PaymentResponse => {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new Error("Stored payment idempotency response is invalid.");
  }
  const snapshot = value as Record<string, Prisma.JsonValue>;
  const requiredStrings = [
    "id", "createdAt", "updatedAt", "mode", "purpose", "amount", "date", "serviceId",
  ] as const;
  if (requiredStrings.some((key) => typeof snapshot[key] !== "string")) {
    throw new Error("Stored payment idempotency response is incomplete.");
  }
  const paymentProofFileId = snapshot.paymentProofFileId;
  if (paymentProofFileId !== null && typeof paymentProofFileId !== "string") {
    throw new Error("Stored payment idempotency proof reference is invalid.");
  }

  return {
    id: snapshot.id as string,
    createdAt: new Date(snapshot.createdAt as string),
    updatedAt: new Date(snapshot.updatedAt as string),
    mode: snapshot.mode as PaymentMode,
    purpose: snapshot.purpose as PaymentPurpose,
    amount: snapshot.amount as string,
    date: snapshot.date as string,
    serviceId: snapshot.serviceId as string,
    paymentProofFileId: paymentProofFileId as string | null,
    paymentProofFile: snapshot.paymentProofFile as PaymentResponse["paymentProofFile"],
  };
};

const hashPaymentPayload = (data: PaymentPayload): string => {
  const normalizedPayload = {
    mode: data.mode,
    purpose: data.purpose,
    amount: data.amount.toFixed(2),
    date: serializeDate(data.date),
    serviceId: data.serviceId,
    paymentProofFileId: data.paymentProofFileId,
  };

  return createHash("sha256")
    .update("payment-create-v1\0")
    .update(JSON.stringify(normalizedPayload))
    .digest("hex");
};

const normalizeFinancialPayment = (
  payment: FinancialPaymentFields | Omit<FinancialPaymentFields, "paymentProofFileId">,
) => ({
  mode: payment.mode,
  purpose: payment.purpose,
  amount: payment.amount.toFixed(2),
  date: serializeDate(payment.date),
  ...(Object.prototype.hasOwnProperty.call(payment, "paymentProofFileId")
    ? { paymentProofFileId: (payment as FinancialPaymentFields).paymentProofFileId }
    : {}),
});

const hashServiceFinancialBatch = (
  serviceId: string,
  data: ServiceFinancialBatchInput,
): string => {
  const terms = Object.fromEntries(
    Object.entries(data.serviceTerms).map(([key, value]) => [
      key,
      value instanceof Prisma.Decimal ? value.toFixed(2) : value,
    ]),
  );
  return createHash("sha256")
    .update("service-financial-batch-v1\0")
    .update(JSON.stringify({
      serviceId,
      expectedServiceUpdatedAt: data.expectedServiceUpdatedAt.toISOString(),
      serviceTerms: terms,
      paymentUpdates: data.paymentUpdates.map((update) => ({
        paymentId: update.paymentId,
        expectedUpdatedAt: update.expectedUpdatedAt.toISOString(),
        payment: normalizeFinancialPayment(update.payment),
      })),
      paymentCreates: data.paymentCreates.map((create) => ({
        idempotencyKey: create.idempotencyKey,
        payment: normalizeFinancialPayment(create.payment),
        paymentProof: create.paymentProof,
      })),
    }))
    .digest("hex");
};

const financialServiceSelect = {
  id: true,
  createdAt: true,
  updatedAt: true,
  serviceProviderId: true,
  eventBookingId: true,
  contractedAmount: true,
  customerPaidAmount: true,
  grossCommission: true,
  deduction: true,
  commissionPaidAmount: true,
  invoiceFileId: true,
} satisfies Prisma.ServiceSelect;

const serializeFinancialService = (
  service: Prisma.ServiceGetPayload<{ select: typeof financialServiceSelect }>,
): FinancialTransactionServiceResponse => ({
  ...service,
  contractedAmount: serializeOptionalAmount(service.contractedAmount),
  customerPaidAmount: serializeOptionalAmount(service.customerPaidAmount),
  grossCommission: serializeOptionalAmount(service.grossCommission),
  deduction: serializeOptionalAmount(service.deduction),
  commissionPaidAmount: serializeOptionalAmount(service.commissionPaidAmount),
});

const financialBatchSnapshot = (
  result: Omit<ServiceFinancialBatchResult, "idempotencyReplay">,
): Prisma.InputJsonValue =>
  JSON.parse(JSON.stringify(result)) as Prisma.InputJsonValue;

const financialBatchFromSnapshot = (
  value: Prisma.JsonValue,
): Omit<ServiceFinancialBatchResult, "idempotencyReplay"> => {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new Error("Stored financial-transaction response is invalid.");
  }
  const snapshot = value as Record<string, Prisma.JsonValue>;
  if (
    snapshot.service === null ||
    Array.isArray(snapshot.service) ||
    typeof snapshot.service !== "object"
  ) {
    throw new Error("Stored financial-transaction service response is invalid.");
  }
  const service = snapshot.service as Record<string, Prisma.JsonValue>;
  if (typeof service.createdAt !== "string" || typeof service.updatedAt !== "string") {
    throw new Error("Stored financial-transaction service timestamps are invalid.");
  }
  return {
    service: {
      ...(service as unknown as FinancialTransactionServiceResponse),
      createdAt: new Date(service.createdAt),
      updatedAt: new Date(service.updatedAt),
    },
    updatedPayments: Array.isArray(snapshot.updatedPayments)
      ? snapshot.updatedPayments.map(paymentFromSnapshot)
      : (() => { throw new Error("Stored financial-batch updates are invalid."); })(),
    createdPayments: Array.isArray(snapshot.createdPayments)
      ? snapshot.createdPayments.map(paymentFromSnapshot)
      : (() => { throw new Error("Stored financial-batch creates are invalid."); })(),
  };
};

const findIdempotencyReplay = async (
  idempotencyKey: string,
  requestHash: string,
): Promise<CreatePaymentResult | null> => {
  const request = await prisma.paymentCreationRequest.findUnique({
    where: { idempotencyKey },
    select: {
      requestHash: true,
      responseSnapshot: true,
    },
  });
  if (request === null) return null;
  if (request.requestHash !== requestHash) throw idempotencyPayloadConflictError();
  return { payment: paymentFromSnapshot(request.responseSnapshot), idempotencyReplay: true };
};

const adjustServicePaymentTotal = async (
  tx: Prisma.TransactionClient,
  serviceId: string,
  purpose: PaymentPurpose,
  delta: Prisma.Decimal,
): Promise<void> => {
  if (purpose === "CUSTOMER_RECEIPT") {
    const updated = await tx.$queryRaw<Array<{ id: string }>>`
      UPDATE "Service"
      SET
        "customerPaidAmount" = GREATEST(COALESCE("customerPaidAmount", 0) + ${delta}, 0),
        "updatedAt" = GREATEST(
          "updatedAt" + INTERVAL '1 millisecond',
          clock_timestamp() AT TIME ZONE 'UTC'
        )
      WHERE "id" = ${serviceId}
        AND GREATEST(COALESCE("customerPaidAmount", 0) + ${delta}, 0)
          <= ${DECIMAL_10_2_MAX_STRING}::numeric
      RETURNING "id"
    `;
    if (updated.length === 0) {
      throw new HttpError(
        400,
        `customerPaidAmount cannot exceed ${DECIMAL_10_2_MAX_STRING}.`,
      );
    }
  } else if (purpose === "COMMISSION_PAYOUT") {
    const updated = await tx.$queryRaw<Array<{ id: string }>>`
      UPDATE "Service"
      SET
        "commissionPaidAmount" = GREATEST(COALESCE("commissionPaidAmount", 0) + ${delta}, 0),
        "updatedAt" = GREATEST(
          "updatedAt" + INTERVAL '1 millisecond',
          clock_timestamp() AT TIME ZONE 'UTC'
        )
      WHERE "id" = ${serviceId}
        AND GREATEST(COALESCE("commissionPaidAmount", 0) + ${delta}, 0)
          <= ${DECIMAL_10_2_MAX_STRING}::numeric
      RETURNING "id"
    `;
    if (updated.length === 0) {
      throw new HttpError(
        400,
        `commissionPaidAmount cannot exceed ${DECIMAL_10_2_MAX_STRING}.`,
      );
    }
  } else {
    throw legacyPaymentRequiresClassificationError();
  }
};

const assertPaymentReferences = async (
  data: PaymentPayload,
  client: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<void> => {
  const [service, file] = await Promise.all([
    client.service.findUnique({
      where: { id: data.serviceId },
      select: { eventBookingId: true },
    }),
    data.paymentProofFileId === null
      ? Promise.resolve(null)
      : client.file.findUnique({
          where: { id: data.paymentProofFileId },
          select: { eventBookingId: true, retiredAt: true },
        }),
  ]);
  if (service === null) throw serviceNotFoundError();
  if (data.paymentProofFileId !== null && file === null) throw fileNotFoundError();
  if (file !== null && file.retiredAt !== null) throw fileNotFoundError();
  if (file !== null && file.eventBookingId !== service.eventBookingId) {
    throw proofBookingMismatchError();
  }
};

const lockPayment = async (
  tx: Prisma.TransactionClient,
  id: string,
): Promise<{
  serviceId: string;
  purpose: PaymentPurpose;
  amount: Prisma.Decimal;
  paymentProofFileId: string | null;
  updatedAt: Date;
}> => {
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "Payment" WHERE "id" = ${id} FOR UPDATE
  `;
  if (locked.length === 0) throw paymentNotFoundError();
  return tx.payment.findUniqueOrThrow({
    where: { id },
    select: {
      serviceId: true,
      purpose: true,
      amount: true,
      paymentProofFileId: true,
      updatedAt: true,
    },
  });
};

const lockPaymentMutation = async (
  tx: Prisma.TransactionClient,
  id: string,
): Promise<void> => {
  // This application-level transaction lock serializes mutations of one
  // payment without taking the Payment row before its parent rows. A Payment
  // row lock here would invert the EventBooking -> Service -> Payment order
  // used by booking deletion cascades.
  await tx.$queryRaw<Array<{ lock: string }>>`
    SELECT pg_advisory_xact_lock(
      hashtext('payment-mutation'),
      hashtext(${id})
    )::text AS "lock"
  `;
};

const lockPaymentEventBookings = async (
  tx: Prisma.TransactionClient,
  eventBookingIds: string[],
): Promise<void> => {
  const sortedIds = [...new Set(eventBookingIds)].sort();
  if (sortedIds.length === 0) return;

  // Missing parents are resolved by the child Service/File lock phase below.
  // Not failing here lets us report the caller-controlled reference that was
  // actually deleted during a race.
  await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "EventBooking"
    WHERE "id" IN (${Prisma.join(sortedIds)})
    ORDER BY "id"
    FOR UPDATE
  `;
};

const lockPaymentServices = async (
  tx: Prisma.TransactionClient,
  serviceIds: string[],
): Promise<void> => {
  const sortedIds = [...new Set(serviceIds)].sort();
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "Service"
    WHERE "id" IN (${Prisma.join(sortedIds)})
    ORDER BY "id"
    FOR UPDATE
  `;

  if (locked.length !== sortedIds.length) {
    throw serviceNotFoundError();
  }
};

const lockPaymentProofFiles = async (
  tx: Prisma.TransactionClient,
  fileIds: string[],
): Promise<Array<{ id: string; eventBookingId: string | null }>> => {
  const sortedIds = [...new Set(fileIds)].sort();
  if (sortedIds.length === 0) return [];

  const locked = await tx.$queryRaw<Array<{
    id: string;
    eventBookingId: string | null;
  }>>`
    SELECT "id", "eventBookingId"
    FROM "File"
    WHERE "id" IN (${Prisma.join(sortedIds)})
      AND "retiredAt" IS NULL
    ORDER BY "id"
    FOR UPDATE
  `;

  if (locked.length !== sortedIds.length) {
    throw fileNotFoundError();
  }

  return locked;
};

const getPaymentReferenceParents = async (
  tx: Prisma.TransactionClient,
  serviceIds: string[],
  fileIds: string[],
): Promise<string[]> => {
  const [services, files] = await Promise.all([
    tx.service.findMany({
      where: { id: { in: [...new Set(serviceIds)] } },
      select: { eventBookingId: true },
    }),
    fileIds.length === 0
      ? Promise.resolve([])
      : tx.file.findMany({
          where: { id: { in: [...new Set(fileIds)] } },
          select: { eventBookingId: true },
        }),
  ]);

  return [
    ...services.map((service) => service.eventBookingId),
    ...files.flatMap((file) =>
      file.eventBookingId === null ? [] : [file.eventBookingId]
    ),
  ];
};

const lockNewPaymentReferences = async (
  tx: Prisma.TransactionClient,
  data: PaymentPayload,
): Promise<void> => {
  const fileIds = data.paymentProofFileId === null ? [] : [data.paymentProofFileId];
  const eventBookingIds = await getPaymentReferenceParents(tx, [data.serviceId], fileIds);

  await lockPaymentEventBookings(tx, eventBookingIds);
  await lockPaymentServices(tx, [data.serviceId]);
  await lockPaymentProofFiles(tx, fileIds);
  await assertPaymentReferences(data, tx);
};

const lockExistingPaymentReferences = async (
  tx: Prisma.TransactionClient,
  id: string,
  target: Pick<PaymentPayload, "serviceId" | "paymentProofFileId"> | null,
): Promise<{
  serviceId: string;
  purpose: PaymentPurpose;
  amount: Prisma.Decimal;
  paymentProofFileId: string | null;
  updatedAt: Date;
}> => {
  await lockPaymentMutation(tx, id);

  const snapshot = await tx.payment.findUnique({
    where: { id },
    select: {
      serviceId: true,
      purpose: true,
      amount: true,
      paymentProofFileId: true,
      updatedAt: true,
    },
  });
  if (snapshot === null) throw paymentNotFoundError();

  const serviceIds = [snapshot.serviceId, ...(target === null ? [] : [target.serviceId])];
  const fileIds = [
    ...(snapshot.paymentProofFileId === null ? [] : [snapshot.paymentProofFileId]),
    ...(target?.paymentProofFileId === null || target === null
      ? []
      : [target.paymentProofFileId]),
  ];
  const eventBookingIds = await getPaymentReferenceParents(tx, serviceIds, fileIds);

  await lockPaymentEventBookings(tx, eventBookingIds);
  await lockPaymentServices(tx, serviceIds);
  await lockPaymentProofFiles(tx, fileIds);

  const locked = await lockPayment(tx, id);
  if (
    locked.serviceId !== snapshot.serviceId ||
    locked.paymentProofFileId !== snapshot.paymentProofFileId
  ) {
    // All application mutations take the advisory lock, so reaching this path
    // means an out-of-band writer violated the lock protocol. Abort instead of
    // updating rows that were not included in the ordered lock phase.
    throw new Error("Payment references changed outside the mutation lock protocol.");
  }

  return locked;
};

export const createPayment = async (data: PaymentPayload): Promise<PaymentResponse> => {
  return (await createPaymentIdempotently(data, null)).payment;
};

export const createPaymentIdempotently = async (
  data: PaymentPayload,
  idempotencyKey: string | null,
): Promise<CreatePaymentResult> => {
  const requestHash = idempotencyKey === null ? null : hashPaymentPayload(data);
  if (idempotencyKey !== null && requestHash !== null) {
    const replay = await findIdempotencyReplay(idempotencyKey, requestHash);
    if (replay !== null) return replay;
  }

  try {
    const payment = await prisma.$transaction(async (tx) => {
      await authorizeClassifiedPaymentWrite(tx);
      await lockNewPaymentReferences(tx, data);
      const created = await tx.payment.create({ data, select: paymentSelect });
      await adjustServicePaymentTotal(tx, data.serviceId, data.purpose, data.amount);
      if (idempotencyKey !== null && requestHash !== null) {
        await tx.paymentCreationRequest.create({
          data: {
            idempotencyKey,
            requestHash,
            paymentId: created.id,
            responseSnapshot: paymentSnapshot(created),
          },
        });
      }
      return created;
    });

    return { payment: serializePayment(payment), idempotencyReplay: false };
  } catch (error) {
    if (idempotencyKey !== null && requestHash !== null && isUniqueConstraintError(error)) {
      const replay = await findIdempotencyReplay(idempotencyKey, requestHash);
      if (replay !== null) return replay;
    }
    if (isForeignKeyError(error)) {
      await assertPaymentReferences(data);
    }

    throw error;
  }
};

export const applyServiceFinancialBatch = async (
  serviceId: string,
  data: ServiceFinancialBatchInput,
  idempotencyKey: string,
): Promise<ServiceFinancialBatchResult> => {
  const requestHash = hashServiceFinancialBatch(serviceId, data);

  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$queryRaw<Array<{ lock: string }>>`
        SELECT pg_advisory_xact_lock(
          hashtext('financial-transaction-idempotency'),
          hashtext(${idempotencyKey})
        )::text AS "lock"
      `;
      const existingRequest = await tx.serviceFinancialBatchRequest.findUnique({
        where: { idempotencyKey },
        select: { requestHash: true, responseSnapshot: true },
      });
      if (existingRequest !== null) {
        if (existingRequest.requestHash !== requestHash) {
          throw financialIdempotencyConflictError();
        }
        return {
          ...financialBatchFromSnapshot(existingRequest.responseSnapshot),
          idempotencyReplay: true,
        };
      }

      // Every existing-payment mutation takes these advisory locks before any
      // EventBooking or Service row lock. Direct PUT/DELETE uses the same
      // Payment -> EventBooking -> Service -> File -> Payment-row order. Taking
      // the parent Service first here would deadlock a direct mutation that
      // already owns the payment advisory lock and is waiting for that Service.
      const sortedPaymentIds = [...new Set(
        data.paymentUpdates.map((update) => update.paymentId),
      )].sort();
      for (const paymentId of sortedPaymentIds) {
        await lockPaymentMutation(tx, paymentId);
      }

      const snapshot = await tx.service.findUnique({
        where: { id: serviceId },
        select: { eventBookingId: true },
      });
      if (snapshot === null) throw serviceNotFoundError();
      await lockPaymentEventBookings(tx, [snapshot.eventBookingId]);
      await lockPaymentServices(tx, [serviceId]);

      const current = await tx.service.findUnique({
        where: { id: serviceId },
        select: { updatedAt: true },
      });
      if (current === null) throw serviceNotFoundError();
      if (current.updatedAt.getTime() !== data.expectedServiceUpdatedAt.getTime()) {
        throw serviceChangedError();
      }

      await authorizeClassifiedPaymentWrite(tx);

      const paymentSnapshots = sortedPaymentIds.length === 0
        ? []
        : await tx.payment.findMany({
            where: { id: { in: sortedPaymentIds } },
            select: {
              id: true,
              serviceId: true,
              purpose: true,
              amount: true,
              paymentProofFileId: true,
              updatedAt: true,
            },
          });
      if (paymentSnapshots.length !== sortedPaymentIds.length) {
        throw paymentNotFoundError();
      }
      if (paymentSnapshots.some((payment) => payment.serviceId !== serviceId)) {
        throw new HttpError(409, "Payment does not belong to this service.");
      }

      const updateProofFileIds = data.paymentUpdates.flatMap((update) =>
        update.payment.paymentProofFileId === null
          ? []
          : [update.payment.paymentProofFileId]
      );
      const oldProofFileIds = paymentSnapshots.flatMap((payment) =>
        payment.paymentProofFileId === null ? [] : [payment.paymentProofFileId]
      );
      const lockedProofs = await lockPaymentProofFiles(
        tx,
        [...oldProofFileIds, ...updateProofFileIds],
      );
      if (
        lockedProofs.some(
          (file) => file.eventBookingId !== snapshot.eventBookingId,
        )
      ) {
        throw proofBookingMismatchError();
      }
      if (sortedPaymentIds.length > 0) {
        await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "Payment"
          WHERE "id" IN (${Prisma.join(sortedPaymentIds)})
          ORDER BY "id"
          FOR UPDATE
        `;
      }
      const lockedPayments = sortedPaymentIds.length === 0
        ? []
        : await tx.payment.findMany({
            where: { id: { in: sortedPaymentIds } },
            select: {
              id: true,
              serviceId: true,
              purpose: true,
              amount: true,
              paymentProofFileId: true,
              updatedAt: true,
            },
          });
      const lockedById = new Map(lockedPayments.map((payment) => [payment.id, payment]));
      for (const paymentSnapshot of paymentSnapshots) {
        const locked = lockedById.get(paymentSnapshot.id);
        if (
          locked === undefined ||
          locked.serviceId !== paymentSnapshot.serviceId ||
          locked.paymentProofFileId !== paymentSnapshot.paymentProofFileId
        ) {
          throw paymentChangedError();
        }
      }

      if (Object.keys(data.serviceTerms).length > 0) {
        await tx.service.update({
          where: { id: serviceId },
          data: data.serviceTerms,
        });
      }

      const updatedPayments: PaymentResponse[] = [];
      for (const update of data.paymentUpdates) {
        const existing = lockedById.get(update.paymentId);
        if (existing === undefined) throw paymentNotFoundError();
        if (existing.updatedAt.getTime() !== update.expectedUpdatedAt.getTime()) {
          throw paymentChangedError();
        }
        if (existing.purpose === "LEGACY_UNCLASSIFIED") {
          throw legacyPaymentRequiresClassificationError();
        }
        await adjustServicePaymentTotal(
          tx,
          serviceId,
          existing.purpose,
          existing.amount.negated(),
        );
        await adjustServicePaymentTotal(
          tx,
          serviceId,
          update.payment.purpose,
          update.payment.amount,
        );
        const updated = await tx.payment.update({
          where: { id: update.paymentId },
          data: { ...update.payment, serviceId },
          select: paymentSelect,
        });
        updatedPayments.push(serializePayment(updated));
      }

      const nestedKeys = data.paymentCreates.map((create) => create.idempotencyKey);
      if (nestedKeys.length > 0) {
        const existingNested = await tx.paymentCreationRequest.findFirst({
          where: { idempotencyKey: { in: nestedKeys } },
          select: { idempotencyKey: true },
        });
        if (existingNested !== null) {
          throw new HttpError(
            409,
            `Payment idempotency key ${existingNested.idempotencyKey} has already been used.`,
          );
        }
      }
      const createdPayments: PaymentResponse[] = [];
      for (const create of data.paymentCreates) {
        const proof = create.paymentProof === null
          ? null
          : await tx.file.create({
              data: {
                ...create.paymentProof,
                eventBookingId: snapshot.eventBookingId,
              },
              select: { id: true },
            });
        const paymentData: PaymentPayload = {
          ...create.payment,
          serviceId,
          paymentProofFileId: proof?.id ?? null,
        };
        const payment = await tx.payment.create({
          data: paymentData,
          select: paymentSelect,
        });
        await adjustServicePaymentTotal(
          tx,
          serviceId,
          create.payment.purpose,
          create.payment.amount,
        );
        await tx.paymentCreationRequest.create({
          data: {
            idempotencyKey: create.idempotencyKey,
            requestHash: hashPaymentPayload(paymentData),
            paymentId: payment.id,
            responseSnapshot: paymentSnapshot(payment),
          },
        });
        createdPayments.push(serializePayment(payment));
      }

      const service = await tx.service.findUniqueOrThrow({
        where: { id: serviceId },
        select: financialServiceSelect,
      });
      const response = {
        service: serializeFinancialService(service),
        updatedPayments,
        createdPayments,
      };
      await tx.serviceFinancialBatchRequest.create({
        data: {
          idempotencyKey,
          requestHash,
          responseSnapshot: financialBatchSnapshot(response),
        },
      });
      return { ...response, idempotencyReplay: false };
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      const proofPaths = data.paymentCreates.flatMap((create) =>
        create.paymentProof === null ? [] : [create.paymentProof.gcsPath]
      );
      const duplicateProof = proofPaths.length === 0
        ? null
        : await prisma.file.findFirst({
            where: { gcsPath: { in: proofPaths } },
            select: { id: true },
          });
      if (duplicateProof !== null) {
        throw new HttpError(409, "A file with that gcsPath already exists.");
      }
      throw financialIdempotencyConflictError();
    }
    throw error;
  }
};

export const getPaymentById = async (id: string): Promise<PaymentResponse> => {
  const payment = await prisma.payment.findUnique({
    where: {
      id,
    },
    select: paymentSelect,
  });

  if (payment === null) {
    throw paymentNotFoundError();
  }

  return serializePayment(payment);
};

export const updatePayment = async (
  id: string,
  input: UpdatePaymentInput,
): Promise<PaymentResponse> => {
  const { expectedUpdatedAt, ...data } = input;
  try {
    const payment = await prisma.$transaction(async (tx) => {
      await authorizeClassifiedPaymentWrite(tx);
      const existing = await lockExistingPaymentReferences(tx, id, data);
      if (existing.updatedAt.getTime() !== expectedUpdatedAt.getTime()) {
        throw paymentChangedError();
      }
      if (existing.purpose === "LEGACY_UNCLASSIFIED") {
        if (existing.serviceId !== data.serviceId || !existing.amount.equals(data.amount)) {
          throw legacyPaymentRequiresClassificationError();
        }
        if (
          data.paymentProofFileId !== null &&
          data.paymentProofFileId === existing.paymentProofFileId
        ) {
          const [service, file] = await Promise.all([
            tx.service.findUnique({
              where: { id: data.serviceId },
              select: { eventBookingId: true },
            }),
            tx.file.findUnique({
              where: { id: data.paymentProofFileId },
              select: { eventBookingId: true, retiredAt: true },
            }),
          ]);
          if (service === null) throw serviceNotFoundError();
          if (file === null) throw fileNotFoundError();
          if (file.retiredAt !== null) throw fileNotFoundError();
          if (
            file.eventBookingId !== null &&
            file.eventBookingId !== service.eventBookingId
          ) {
            throw proofBookingMismatchError();
          }
          if (file.eventBookingId === null) {
            const conflictingReference = await tx.payment.findFirst({
              where: {
                id: { not: id },
                paymentProofFileId: data.paymentProofFileId,
                service: { eventBookingId: { not: service.eventBookingId } },
              },
              select: { id: true },
            });
            if (conflictingReference !== null) throw proofBookingMismatchError();
            await tx.file.update({
              where: { id: data.paymentProofFileId },
              data: { eventBookingId: service.eventBookingId },
            });
          }
        } else {
          await assertPaymentReferences(data, tx);
        }
        // Classification is metadata-only: historical Service aggregate values
        // already include the payment, but their source column was not recorded.
      } else {
        await assertPaymentReferences(data, tx);
        await adjustServicePaymentTotal(tx, existing.serviceId, existing.purpose, existing.amount.negated());
        await adjustServicePaymentTotal(tx, data.serviceId, data.purpose, data.amount);
      }
      const updated = await tx.payment.update({ where: { id }, data, select: paymentSelect });
      return updated;
    });

    return serializePayment(payment);
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2025"
    ) {
      throw paymentNotFoundError();
    }

    if (isForeignKeyError(error)) {
      // Re-resolve every caller-controlled reference after a concurrent FK
      // failure so the API reports the actual missing service/file or the
      // cross-booking proof conflict instead of blaming the service blindly.
      await assertPaymentReferences(data);
    }

    throw error;
  }
};

export const deletePayment = async (id: string): Promise<void> => {
  try {
    await prisma.$transaction(async (tx) => {
      await authorizeClassifiedPaymentWrite(tx);
      const existing = await lockExistingPaymentReferences(tx, id, null);
      if (existing.purpose === "LEGACY_UNCLASSIFIED") {
        throw legacyPaymentRequiresClassificationError();
      }
      await tx.payment.delete({ where: { id } });
      await adjustServicePaymentTotal(tx, existing.serviceId, existing.purpose, existing.amount.negated());
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
      throw paymentNotFoundError();
    }
    throw error;
  }
};

export const listPayments = async ({
  limit,
  cursor,
  serviceId,
  purpose,
}: ListPaymentsInput): Promise<ListPaymentsResponse> => {
  const whereConditions: Prisma.PaymentWhereInput[] = [];
  const cursorWhere = buildCreatedAtDescCursorWhere(cursor);

  if (cursorWhere !== undefined) {
    whereConditions.push(cursorWhere);
  }

  if (serviceId !== null) {
    whereConditions.push({
      serviceId,
    });
  }

  if (purpose !== null) {
    whereConditions.push({ purpose });
  }

  const payments = await prisma.payment.findMany({
    where:
      whereConditions.length === 0
        ? undefined
        : whereConditions.length === 1
          ? whereConditions[0]
          : {
              AND: whereConditions,
            },
    orderBy: buildCreatedAtDescCursorOrderBy(),
    take: limit + 1,
    select: paymentSelect,
  });

  return buildCursorPage({
    items: payments.map(serializePayment),
    limit,
    getCursor: getCreatedAtCursor,
  });
};
