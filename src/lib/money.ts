import { Prisma } from "../generated/prisma/client.js";

// The most that a Decimal(10, 2) column can hold.
export const largestAmount = new Prisma.Decimal("99999999.99");

// An amount of 0 or more, with up to 2 decimal places.
export const decimalPattern = /^\d+(?:\.\d{1,2})?$/;

// An empty amount and an amount of 0 aren't the same.
export const isSameAmount = (left: Prisma.Decimal | null, right: Prisma.Decimal | null): boolean =>
  left === null || right === null ? left === right : left.equals(right);

export const serializeDecimal = (value: Prisma.Decimal | null): string | null =>
  value === null ? null : value.toFixed(2);
