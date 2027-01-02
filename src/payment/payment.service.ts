import type {
  PaymentGetPayload,
  PaymentSelect,
} from "../generated/prisma/models/Payment.js";
import { Prisma } from "../generated/prisma/client.js";
import type { PaymentMode } from "../generated/prisma/enums.js";
import { HttpError } from "../auth/http-error.js";
import {
  buildCursorPage,
  createdAtPaging,
  type CreatedAtCursor,
  type CursorListResult,
  type CursorPageParams,
} from "../lib/listing.js";
import { getUniqueConstraintKey, isForeignKeyError } from "../lib/prisma-errors.js";
import { prisma } from "../lib/prisma.js";
import { addToPaidTotal, lockServicePaidTotals, type PaidTotalKind } from "./paid-totals.js";

const paymentSelect = {
  id: true,
  createdAt: true,
  updatedAt: true,
  mode: true,
  amount: true,
  date: true,
  serviceId: true,
  paymentProofFileId: true,
  paymentProofFile: { select: { gcsPath: true, originalName: true } },
  kind: true,
} satisfies PaymentSelect;

type PaymentRecord = PaymentGetPayload<{
  select: typeof paymentSelect;
}>;

type PaymentDetails = {
  mode: PaymentMode;
  date: Date;
  serviceId: string;
  paymentProofFileId: string | null;
};

export type PaymentCreatePayload = PaymentDetails & {
  amount: Prisma.Decimal;
  kind: PaidTotalKind;
  requestId: string;
};

// Without an amount, the stored one stays.
export type PaymentUpdatePayload = PaymentDetails & {
  amount?: Prisma.Decimal;
  // The payment's updatedAt when it was read, for a change that is only saved while it is still the same.
  baseUpdatedAt?: Date;
};

export type PaymentResponse = Omit<PaymentRecord, "amount" | "date"> & {
  amount: string;
  date: string;
};

export type PaymentListCursor = CreatedAtCursor;
export type ListPaymentsInput = CursorPageParams<PaymentListCursor> & {
  serviceId: string | null;
  eventBookingId: string | null;
};
export type ListPaymentsResponse = CursorListResult<PaymentResponse>;

const paymentNotFoundError = () => new HttpError(404, "Payment not found.");
const fileNotFoundError = () => new HttpError(404, "File not found.");

const serializeAmount = (value: Prisma.Decimal): string => {
  return value.toFixed(2);
};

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

// A service package's file isn't a proof: removing it from the package would take it from the payment too. A document
// that was removed isn't one either, and until the transaction ends nobody can remove this one.
const assertProofFileIsAllowed = async (tx: Prisma.TransactionClient, id: string | null): Promise<void> => {
  if (id === null) {
    return;
  }

  const [file] = await tx.$queryRaw<Array<{ servicePackageId: string | null; removedAt: Date | null }>>`
    SELECT "servicePackageId", "removedAt" FROM "File" WHERE "id" = ${id} FOR KEY SHARE
  `;

  if (file === undefined || file.servicePackageId !== null || file.removedAt !== null) {
    throw fileNotFoundError();
  }
};

// Runs one transaction that has locked its service, so the only record that can be missing is the proof file.
const writePayment = async (
  write: (tx: Prisma.TransactionClient) => Promise<PaymentRecord>,
): Promise<PaymentResponse> => {
  try {
    return serializePayment(await prisma.$transaction(write));
  } catch (error) {
    throw isForeignKeyError(error) ? fileNotFoundError() : error;
  }
};

export const createPayment = async (data: PaymentCreatePayload): Promise<PaymentResponse> => {
  try {
    return await writePayment(async (tx) => {
      // Before the lookup, or two equal requests could both find nothing.
      const totals = await lockServicePaidTotals(tx, data.serviceId);
      const storedPayment = await tx.payment.findUnique({
        where: { requestId: data.requestId },
        select: { ...paymentSelect, removedAt: true },
      });

      if (storedPayment !== null) {
        const { removedAt, ...payment } = storedPayment;

        if (removedAt !== null) {
          throw new HttpError(409, "This payment was removed.");
        }

        return payment;
      }

      await assertProofFileIsAllowed(tx, data.paymentProofFileId);
      const payment = await tx.payment.create({ data, select: paymentSelect });
      await addToPaidTotal(tx, data.serviceId, data.kind, totals, data.amount);

      return payment;
    });
  } catch (error) {
    // A request for another service has just stored this id, so the next try finds its payment.
    if (getUniqueConstraintKey(error) === "requestId") {
      return createPayment(data);
    }

    throw error;
  }
};

export const getPaymentById = async (id: string): Promise<PaymentResponse> => {
  const payment = await prisma.payment.findUnique({
    where: {
      id,
      removedAt: null,
    },
    select: paymentSelect,
  });

  if (payment === null) {
    throw paymentNotFoundError();
  }

  return serializePayment(payment);
};

export const updatePayment = (
  id: string,
  { serviceId, baseUpdatedAt, ...data }: PaymentUpdatePayload,
): Promise<PaymentResponse> =>
  writePayment(async (tx) => {
    // Before the payment is read, so that its amount can't change in between.
    const totals = await lockServicePaidTotals(tx, serviceId);
    const storedPayment = await tx.payment.findUnique({
      where: { id, removedAt: null },
      select: { serviceId: true, amount: true, kind: true, updatedAt: true },
    });

    if (storedPayment === null) {
      throw paymentNotFoundError();
    }

    if (storedPayment.serviceId !== serviceId) {
      throw new HttpError(400, "A payment can't move to another service.");
    }

    if (baseUpdatedAt !== undefined && storedPayment.updatedAt.getTime() !== baseUpdatedAt.getTime()) {
      throw new HttpError(409, "Someone else has changed this payment. Check it and save again.", "PAYMENT_CHANGED");
    }

    const change = (data.amount ?? storedPayment.amount).minus(storedPayment.amount);

    if (storedPayment.kind !== "UNSORTED") {
      await addToPaidTotal(tx, serviceId, storedPayment.kind, totals, change);
    } else if (!change.isZero()) {
      throw new HttpError(
        409,
        "This older payment isn't marked as customer or commission yet, so its amount can't change.",
      );
    }

    await assertProofFileIsAllowed(tx, data.paymentProofFileId);

    return tx.payment.update({ where: { id }, data, select: paymentSelect });
  });

// Keeps the record and its proof file.
export const removePayment = async (id: string): Promise<void> => {
  await prisma.$transaction(async (tx) => {
    // A payment never moves to another service, so this can be read before the lock.
    const service = await tx.payment.findUnique({ where: { id }, select: { serviceId: true } });

    if (service === null) {
      throw paymentNotFoundError();
    }

    const totals = await lockServicePaidTotals(tx, service.serviceId);
    // After the lock, so that nobody can remove the payment or change its amount in between.
    const payment = await tx.payment.findUnique({
      where: { id, removedAt: null },
      select: { amount: true, kind: true },
    });

    if (payment === null) {
      throw paymentNotFoundError();
    }

    if (payment.kind === "UNSORTED") {
      throw new HttpError(
        409,
        "This older payment isn't marked as customer or commission yet, so it can't be removed.",
      );
    }

    await addToPaidTotal(tx, service.serviceId, payment.kind, totals, payment.amount.negated());
    await tx.payment.update({ where: { id }, data: { removedAt: new Date() } });
  });
};

export const listPayments = async ({
  limit,
  cursor,
  serviceId,
  eventBookingId,
}: ListPaymentsInput): Promise<ListPaymentsResponse> => {
  const whereConditions: Prisma.PaymentWhereInput[] = [{ removedAt: null }];
  const cursorWhere = createdAtPaging.buildCursorWhere(cursor);

  if (cursorWhere !== undefined) {
    whereConditions.push(cursorWhere);
  }

  if (serviceId !== null) {
    whereConditions.push({
      serviceId,
    });
  }

  if (eventBookingId !== null) {
    whereConditions.push({
      service: { eventBookingId },
    });
  }

  const payments = await prisma.payment.findMany({
    where: {
      AND: whereConditions,
    },
    orderBy: createdAtPaging.orderBy,
    take: limit + 1,
    select: paymentSelect,
  });

  return buildCursorPage({
    items: payments.map(serializePayment),
    limit,
    getCursor: createdAtPaging.getCursor,
  });
};
