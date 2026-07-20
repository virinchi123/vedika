import { Prisma } from "../generated/prisma/client.js";

// PostgreSQL NUMERIC(10, 2) has eight integer digits and two fractional digits.
export const DECIMAL_10_2_MAX_STRING = "99999999.99";
export const DECIMAL_10_2_MAX = new Prisma.Decimal(DECIMAL_10_2_MAX_STRING);

export const exceedsDecimal10_2 = (value: Prisma.Decimal): boolean =>
  value.greaterThan(DECIMAL_10_2_MAX);
