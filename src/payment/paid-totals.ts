import { HttpError } from "../auth/http-error.js";
import { Prisma } from "../generated/prisma/client.js";

export type PaidTotals = {
  customerPaidAmount: Prisma.Decimal | null;
  commissionPaidAmount: Prisma.Decimal | null;
};

const totalFields = {
  CUSTOMER: "customerPaidAmount",
  COMMISSION: "commissionPaidAmount",
} as const;

export type PaidTotalKind = keyof typeof totalFields;

// The most that the amount columns can hold.
const largestAmount = new Prisma.Decimal("99999999.99");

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

  const field = totalFields[kind];
  const total = (totals[field] ?? new Prisma.Decimal(0)).plus(change);

  if (total.lessThan(0)) {
    throw new HttpError(
      409,
      "This change would make the paid total less than 0. The total has to be corrected by whoever maintains the server.",
    );
  }

  assertAmountFits(total);

  await tx.service.update({ where: { id: serviceId }, data: { [field]: total } });
};
