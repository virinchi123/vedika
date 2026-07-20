import type {
  ServiceGetPayload,
  ServiceSelect,
} from "../generated/prisma/models/Service.js";
import { Prisma } from "../generated/prisma/client.js";
import { HttpError } from "../auth/http-error.js";
import { prisma } from "../lib/prisma.js";

const serviceSelect = {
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
  invoiceFile: {
    select: {
      id: true,
      gcsPath: true,
      extension: true,
      originalName: true,
      eventBookingId: true,
      createdAt: true,
      updatedAt: true,
    },
  },
} satisfies ServiceSelect;

type ServiceRecord = ServiceGetPayload<{
  select: typeof serviceSelect;
}>;

export type ServiceResponse = Omit<
  ServiceRecord,
  | "contractedAmount"
  | "customerPaidAmount"
  | "grossCommission"
  | "deduction"
  | "commissionPaidAmount"
> & {
  contractedAmount: string | null;
  customerPaidAmount: string | null;
  grossCommission: string | null;
  deduction: string | null;
  commissionPaidAmount: string | null;
};

export type ServiceUpdatePayload = {
  expectedUpdatedAt: Date;
  contractedAmount?: Prisma.Decimal | null;
  grossCommission?: Prisma.Decimal | null;
  deduction?: Prisma.Decimal | null;
};
export type ReplaceServiceInvoiceInput = {
  expectedInvoiceFileId: string | null;
  expectedServiceUpdatedAt: Date;
  expectedEventBookingUpdatedAt: Date;
  invoiceFile: {
    gcsPath: string;
    extension: string;
    originalName: string | null;
  } | null;
};
export type ReplaceServiceInvoiceResult = {
  service: ServiceResponse;
  retiredInvoiceFile: ServiceResponse["invoiceFile"];
};

type ServiceAmountKey = keyof ServiceUpdatePayload;

const serviceNotFoundError = () => new HttpError(404, "Service not found.");
const serviceChangedError = () => new HttpError(409, "Service changed. Reload and retry.");
const eventBookingChangedError = () =>
  new HttpError(409, "Event booking changed. Reload and retry.");
const invoiceChangedError = () =>
  new HttpError(409, "Service invoice changed. Reload and retry.");

const serializeDecimal = (value: Prisma.Decimal | null): string | null => {
  return value === null ? null : value.toFixed(2);
};

const serializeService = (service: ServiceRecord): ServiceResponse => {
  return {
    ...service,
    contractedAmount: serializeDecimal(service.contractedAmount),
    customerPaidAmount: serializeDecimal(service.customerPaidAmount),
    grossCommission: serializeDecimal(service.grossCommission),
    deduction: serializeDecimal(service.deduction),
    commissionPaidAmount: serializeDecimal(service.commissionPaidAmount),
  };
};

const validateServiceAmounts = (
  amounts: Record<ServiceAmountKey, Prisma.Decimal | null>,
): void => {
  for (const [fieldName, value] of Object.entries(amounts) as Array<
    [ServiceAmountKey, Prisma.Decimal | null]
  >) {
    if (value !== null && value.lessThan(0)) {
      throw new HttpError(400, `${fieldName} must be greater than or equal to 0.`);
    }
  }
};

export const getServiceById = async (id: string): Promise<ServiceResponse> => {
  const service = await prisma.service.findUnique({
    where: {
      id,
    },
    select: serviceSelect,
  });

  if (service === null) {
    throw serviceNotFoundError();
  }

  return serializeService(service);
};

export const updateService = async (
  id: string,
  input: ServiceUpdatePayload,
): Promise<ServiceResponse> => {
  const { expectedUpdatedAt, ...data } = input;
  validateServiceAmounts(
    Object.fromEntries(
      Object.entries(data).filter((entry): entry is [ServiceAmountKey, Prisma.Decimal | null] =>
        entry[1] !== undefined
      ),
    ) as Record<ServiceAmountKey, Prisma.Decimal | null>,
  );

  try {
    const service = await prisma.$transaction(async (tx) => {
      const result = await tx.service.updateMany({
        where: { id, updatedAt: expectedUpdatedAt },
        data: {
          ...data,
          updatedAt: new Date(
            Math.max(Date.now(), expectedUpdatedAt.getTime() + 1),
          ),
        },
      });
      if (result.count === 0) {
        const exists = await tx.service.findUnique({
          where: { id },
          select: { id: true },
        });
        if (exists === null) throw serviceNotFoundError();
        throw serviceChangedError();
      }
      return tx.service.findUniqueOrThrow({ where: { id }, select: serviceSelect });
    });

    return serializeService(service);
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2025"
    ) {
      throw serviceNotFoundError();
    }

    throw error;
  }
};

export const replaceServiceInvoice = async (
  id: string,
  data: ReplaceServiceInvoiceInput,
): Promise<ReplaceServiceInvoiceResult> => {
  try {
    return await prisma.$transaction(async (tx) => {
      const snapshot = await tx.service.findUnique({
        where: { id },
        select: { eventBookingId: true },
      });
      if (snapshot === null) throw serviceNotFoundError();

      const lockedBookings = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "EventBooking"
        WHERE "id" = ${snapshot.eventBookingId}
        FOR UPDATE
      `;
      if (lockedBookings.length === 0) throw serviceNotFoundError();
      const lockedServices = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "Service" WHERE "id" = ${id} FOR UPDATE
      `;
      if (lockedServices.length === 0) throw serviceNotFoundError();

      const current = await tx.service.findUnique({
        where: { id },
        select: {
          updatedAt: true,
          invoiceFileId: true,
          eventBooking: { select: { updatedAt: true } },
          invoiceFile: {
            select: {
              id: true,
              gcsPath: true,
              extension: true,
              originalName: true,
              eventBookingId: true,
              createdAt: true,
              updatedAt: true,
            },
          },
        },
      });
      if (current === null) throw serviceNotFoundError();

      // A unique invoice object path is also a compatibility replay identity.
      // Older Android builds did not send an Idempotency-Key for invoice
      // mutations. If a response was lost after commit, retrying the persisted
      // operation reaches this exact desired-state check and returns 200 rather
      // than creating another File or surfacing a misleading stale-version 409.
      const desiredInvoiceAlreadyApplied = data.invoiceFile === null
        ? current.invoiceFile === null
        : current.invoiceFile !== null &&
          current.invoiceFile.gcsPath === data.invoiceFile.gcsPath &&
          current.invoiceFile.extension === data.invoiceFile.extension &&
          current.invoiceFile.originalName === data.invoiceFile.originalName;
      if (desiredInvoiceAlreadyApplied) {
        const retiredInvoiceFile = data.expectedInvoiceFileId === null
          ? null
          : await tx.file.findFirst({
              where: {
                id: data.expectedInvoiceFileId,
                retiredAt: { not: null },
                retiredFromServiceId: id,
              },
              select: {
                id: true,
                gcsPath: true,
                extension: true,
                originalName: true,
                eventBookingId: true,
                createdAt: true,
                updatedAt: true,
              },
            });
        const service = await tx.service.findUniqueOrThrow({
          where: { id },
          select: serviceSelect,
        });
        return {
          service: serializeService(service),
          retiredInvoiceFile,
        };
      }
      if (current.updatedAt.getTime() !== data.expectedServiceUpdatedAt.getTime()) {
        throw serviceChangedError();
      }
      if (
        current.eventBooking.updatedAt.getTime() !==
        data.expectedEventBookingUpdatedAt.getTime()
      ) {
        throw eventBookingChangedError();
      }
      if (current.invoiceFileId !== data.expectedInvoiceFileId) {
        throw invoiceChangedError();
      }

      if (current.invoiceFileId !== null) {
        await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "File" WHERE "id" = ${current.invoiceFileId} FOR UPDATE
        `;
      }

      let nextInvoiceFileId: string | null = null;
      if (data.invoiceFile !== null) {
        const created = await tx.file.create({
          data: {
            ...data.invoiceFile,
            eventBookingId: snapshot.eventBookingId,
          },
          select: { id: true },
        });
        nextInvoiceFileId = created.id;
      }

      const updatedService = await tx.service.update({
        where: { id },
        data: { invoiceFileId: nextInvoiceFileId },
        select: serviceSelect,
      });

      let retiredInvoiceFile: ServiceResponse["invoiceFile"] = null;
      if (
        current.invoiceFile !== null &&
        current.invoiceFile.id !== nextInvoiceFileId
      ) {
        const [callRecords, voiceNotes, payments, invoiceServices] = await Promise.all([
          tx.callRecord.count({ where: { fileId: current.invoiceFile.id } }),
          tx.voiceNote.count({ where: { fileId: current.invoiceFile.id } }),
          tx.payment.count({ where: { paymentProofFileId: current.invoiceFile.id } }),
          tx.service.count({ where: { invoiceFileId: current.invoiceFile.id } }),
        ]);
        if (callRecords + voiceNotes + payments + invoiceServices === 0) {
          // Keep the unique File row as a durable cleanup outbox/tombstone.
          // A lost HTTP response can then be recovered through
          // GET /file-retirements, and the object path can never be reused for
          // a different upload while an old object still exists.
          await tx.file.update({
            where: { id: current.invoiceFile.id },
            data: {
              retiredAt: new Date(),
              retirementReason: data.invoiceFile === null
                ? "SERVICE_INVOICE_REMOVED"
                : "SERVICE_INVOICE_REPLACED",
              retiredFromServiceId: id,
            },
          });
          retiredInvoiceFile = current.invoiceFile;
        }
      }

      return {
        service: serializeService(updatedService),
        retiredInvoiceFile,
      };
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2025") throw serviceNotFoundError();
      if (error.code === "P2002") {
        throw new HttpError(409, "A file with that gcsPath already exists.");
      }
    }
    throw error;
  }
};
