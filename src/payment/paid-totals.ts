import { HttpError } from "../auth/http-error.js";
import { Prisma } from "../generated/prisma/client.js";
import { largestAmount } from "../lib/money.js";

export type PaidTotals = {
  customerPaidAmount: Prisma.Decimal | null;
  commissionPaidAmount: Prisma.Decimal | null;
};

export const totalFields = {
  CUSTOMER: "customerPaidAmount",
  COMMISSION: "commissionPaidAmount",
} as const;

export type PaidTotalKind = keyof typeof totalFields;

export const paidTotalKinds = Object.keys(totalFields) as PaidTotalKind[];

export const assertAmountFits = (amount: Prisma.Decimal): void => {
  if (amount.greaterThan(largestAmount)) {
    throw new HttpError(400, "The amount is too large.");
  }
};

// Until the transaction ends, nobody else can change or delete this service, or add a payment to it.
export const lockServicePaidTotals = async (
  tx: Prisma.TransactionClient,
  serviceId: string,
): Promise<PaidTotals> => {
  const [totals] = await tx.$queryRaw<PaidTotals[]>`
    SELECT "customerPaidAmount", "commissionPaidAmount" FROM "Service" WHERE "id" = ${serviceId} FOR UPDATE
  `;

  if (totals === undefined) {
    throw new HttpError(404, "Service not found.");
  }

  return totals;
};

// The same for several services at once. Services that don't exist are left out. Everything that locks several uses
// this, because the fixed order keeps two of them from ending in a deadlock.
export const lockServicesPaidTotals = async (
  tx: Prisma.TransactionClient,
  serviceIds: string[],
): Promise<Map<string, PaidTotals>> => {
  const services = await tx.$queryRaw<Array<PaidTotals & { id: string }>>`
    SELECT "id", "customerPaidAmount", "commissionPaidAmount" FROM "Service"
    WHERE "id" = ANY(${serviceIds})
    ORDER BY "id" FOR UPDATE
  `;

  return new Map(services.map(({ id, ...totals }) => [id, totals]));
};

// Call this only while the service is locked.
export const setPaidTotal = async (
  tx: Prisma.TransactionClient,
  serviceId: string,
  kind: PaidTotalKind,
  total: Prisma.Decimal,
): Promise<void> => {
  await tx.service.update({ where: { id: serviceId }, data: { [totalFields[kind]]: total } });
};

// The totals are those that lockServicePaidTotals returned in the same transaction.
export const addToPaidTotal = async (
  tx: Prisma.TransactionClient,
  serviceId: string,
  kind: PaidTotalKind,
  totals: PaidTotals,
  change: Prisma.Decimal,
): Promise<void> => {
  // Otherwise a new date or mode would turn an empty total into 0.
  if (change.isZero()) {
    return;
  }

  const total = (totals[totalFields[kind]] ?? new Prisma.Decimal(0)).plus(change);

  if (total.lessThan(0)) {
    throw new HttpError(
      409,
      "This change would make the paid total less than 0. The total has to be corrected by whoever maintains the server.",
    );
  }

  assertAmountFits(total);

  await setPaidTotal(tx, serviceId, kind, total);
};
