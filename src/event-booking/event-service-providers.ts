import { HttpError } from "../auth/http-error.js";
import { Prisma } from "../generated/prisma/client.js";
import { isForeignKeyError, isMissingRecordError } from "../lib/prisma-errors.js";
import { prisma } from "../lib/prisma.js";
import { lockServicesPaidTotals } from "../payment/paid-totals.js";

const serviceProviderNotFoundError = () => new HttpError(404, "Service provider not found.");

export const assertServiceProvidersExist = async (
  tx: Prisma.TransactionClient,
  serviceProviderIds: string[],
): Promise<void> => {
  const count = await tx.serviceProvider.count({ where: { id: { in: serviceProviderIds } } });

  if (count !== serviceProviderIds.length) {
    throw serviceProviderNotFoundError();
  }
};

/**
 * Runs a transaction that saves an event with these service providers. They aren't locked, so one can disappear after
 * assertServiceProvidersExist. Nothing else can: the event, its status and its type are locked, or it has them already.
 */
export const saveWithServiceProviders = async <TResult>(
  serviceProviderIds: string[],
  save: (tx: Prisma.TransactionClient) => Promise<TResult>,
): Promise<TResult> => {
  try {
    return await prisma.$transaction(save);
  } catch (error) {
    if (isMissingRecordError(error)) {
      throw serviceProviderNotFoundError();
    }

    if (isForeignKeyError(error)) {
      await assertServiceProvidersExist(prisma, serviceProviderIds);
    }

    throw error;
  }
};

/**
 * The names of the providers of those services that have a payment, or a paid total from before payments were recorded
 * one by one. Until the transaction ends, payments for all these services wait. That can't end in a deadlock: a payment
 * locks only its own service, and never the event.
 */
const findPaidProviderNames = async (tx: Prisma.TransactionClient, serviceIds: string[]): Promise<string[]> => {
  await lockServicesPaidTotals(tx, serviceIds);
  // A query of its own, because the one that locks doesn't see payments that were saved while it waited.
  const paidServices = await tx.service.findMany({
    where: {
      id: { in: serviceIds },
      OR: [
        { payments: { some: { removedAt: null } } },
        { customerPaidAmount: { gt: 0 } },
        { commissionPaidAmount: { gt: 0 } },
      ],
    },
    select: { serviceProvider: { select: { name: true } } },
  });

  return paidServices
    .map(({ serviceProvider }) => serviceProvider.name)
    .sort((left, right) => left.localeCompare(right, "en"));
};

const assertServicesCanGo = async (tx: Prisma.TransactionClient, serviceIds: string[]): Promise<void> => {
  const names = await findPaidProviderNames(tx, serviceIds);

  if (names.length > 0) {
    throw new HttpError(
      409,
      `${names.join(", ")} can't be taken off this event, because payments are recorded for them.`,
    );
  }
};

/** Call this only while the event is locked, so that it gets no other services. */
export const assertEventHasNoPayments = async (tx: Prisma.TransactionClient, eventBookingId: string): Promise<void> => {
  const services = await tx.service.findMany({ where: { eventBookingId }, select: { id: true } });
  const names = await findPaidProviderNames(
    tx,
    services.map(({ id }) => id),
  );

  if (names.length > 0) {
    throw new HttpError(409, "An event with payments can't be deleted.");
  }
};

/** Gives the event one service for each of these providers. Those that stay keep their amounts. */
export const syncServices = async (
  tx: Prisma.TransactionClient,
  eventBookingId: string,
  serviceProviderIds: string[],
): Promise<void> => {
  const services = await tx.service.findMany({
    where: { eventBookingId },
    select: { id: true, serviceProviderId: true },
  });
  const existingProviderIds = new Set(services.map(({ serviceProviderId }) => serviceProviderId));
  const newProviderIds = serviceProviderIds.filter((id) => !existingProviderIds.has(id));
  const goneServiceIds = services
    .filter(({ serviceProviderId }) => !serviceProviderIds.includes(serviceProviderId))
    .map(({ id }) => id);

  if (newProviderIds.length > 0) {
    await tx.service.createMany({
      data: newProviderIds.map((serviceProviderId) => ({ eventBookingId, serviceProviderId })),
    });
  }

  if (goneServiceIds.length > 0) {
    await assertServicesCanGo(tx, goneServiceIds);
    await tx.service.deleteMany({ where: { id: { in: goneServiceIds } } });
  }
};
