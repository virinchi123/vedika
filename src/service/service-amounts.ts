import { HttpError } from "../auth/http-error.js";
import type { Prisma } from "../generated/prisma/client.js";
import { isSameAmount } from "../lib/money.js";

/** The amounts of a service that people type. What was paid is worked out from the payments. */
export const serviceAmountKeys = ["contractedAmount", "grossCommission", "deduction"] as const;

export type ServiceAmounts = Record<(typeof serviceAmountKeys)[number], Prisma.Decimal | null>;

// What is left out stays as it is.
export type ServiceAmountChanges = Partial<ServiceAmounts>;

export const changesAnAmount = (stored: ServiceAmounts, changes: ServiceAmountChanges): boolean =>
  serviceAmountKeys.some((key) => {
    const next = changes[key];

    return next !== undefined && !isSameAmount(stored[key], next);
  });

/** Refuses to replace an amount that isn't the one that was loaded any more. Without that one, nothing is compared. */
export const assertAmountsAsLoaded = (
  stored: ServiceAmounts,
  changes: ServiceAmountChanges,
  was: ServiceAmountChanges,
): void => {
  const isReplaced = serviceAmountKeys.some((key) => {
    const [loaded, next] = [was[key], changes[key]];

    return (
      loaded !== undefined &&
      next !== undefined &&
      !isSameAmount(stored[key], loaded) &&
      // The same request again, because its first answer was lost.
      !isSameAmount(stored[key], next)
    );
  });

  if (isReplaced) {
    throw new HttpError(409, "Someone else has changed these amounts. Check them and save again.", "SERVICE_CHANGED");
  }
};
