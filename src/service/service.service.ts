import type {
  ServiceGetPayload,
  ServiceSelect,
} from "../generated/prisma/models/Service.js";
import type { Prisma } from "../generated/prisma/client.js";
import { HttpError, isHttpError } from "../auth/http-error.js";
import { lockEventBooking, touchEventBooking } from "../event-booking/event-booking-lock.js";
import { serializeDecimal } from "../lib/money.js";
import { prisma } from "../lib/prisma.js";
import { lockServicePaidTotals } from "../payment/paid-totals.js";
import {
  assertAmountsAsLoaded,
  changesAnAmount,
  type ServiceAmountChanges,
  type ServiceAmounts,
} from "./service-amounts.js";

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

export type ServiceUpdatePayload = ServiceAmountChanges & {
  // The amounts that were loaded before these changes were begun, where they are known.
  was?: ServiceAmountChanges;
};

const serviceNotFoundError = () => new HttpError(404, "Service not found.");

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

const validateServiceAmounts = (amounts: ServiceAmounts): void => {
  for (const [fieldName, value] of Object.entries(amounts)) {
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

// An event takes its services with it when it is deleted.
const lockEventOfService = async (tx: Prisma.TransactionClient, eventBookingId: string): Promise<void> => {
  try {
    await lockEventBooking(tx, eventBookingId);
  } catch (error) {
    throw isHttpError(error) ? serviceNotFoundError() : error;
  }
};

export const updateService = (
  id: string,
  { was = {}, ...changes }: ServiceUpdatePayload,
): Promise<ServiceResponse> =>
  prisma.$transaction(async (tx) => {
    // A service never moves to another event, so this can be read before the lock.
    const found = await tx.service.findUnique({ where: { id }, select: { eventBookingId: true } });

    if (found === null) {
      throw serviceNotFoundError();
    }

    await lockEventOfService(tx, found.eventBookingId);
    await lockServicePaidTotals(tx, id);
    // A query of its own, because one from before the locks doesn't have what was saved while it waited.
    const stored = await tx.service.findUniqueOrThrow({ where: { id }, select: serviceSelect });

    validateServiceAmounts({
      contractedAmount: changes.contractedAmount === undefined ? stored.contractedAmount : changes.contractedAmount,
      grossCommission: changes.grossCommission === undefined ? stored.grossCommission : changes.grossCommission,
      deduction: changes.deduction === undefined ? stored.deduction : changes.deduction,
    });
    assertAmountsAsLoaded(stored, changes, was);

    const service = await tx.service.update({ where: { id }, data: changes, select: serviceSelect });

    if (changesAnAmount(stored, changes)) {
      await touchEventBooking(tx, found.eventBookingId);
    }

    return serializeService(service);
  });
