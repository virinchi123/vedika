import { Prisma } from "../generated/prisma/client.js";
import { HttpError } from "../auth/http-error.js";
import { ensureObject, parseId, parseIfSent } from "../lib/crud-validation.js";
import { decimalPattern, largestAmount } from "../lib/money.js";
import { serviceAmountKeys, type ServiceAmountChanges } from "./service-amounts.js";
import type { ServiceUpdatePayload } from "./service.service.js";

const acceptedFields = new Set<string>([...serviceAmountKeys, "was"]);

const parseOptionalDecimalField = (
  value: unknown,
  fieldName: string,
): Prisma.Decimal | null | undefined => {
  if (value === undefined) {
    return undefined;
  }

  if (value === null) {
    return null;
  }

  if (typeof value !== "string") {
    throw new HttpError(
      400,
      `${fieldName} must be a decimal string with up to 2 decimal places or null.`,
    );
  }

  const normalizedValue = value.trim();

  if (!normalizedValue) {
    throw new HttpError(400, `${fieldName} must be a decimal string with up to 2 decimal places or null.`);
  }

  // Amounts below 0 are refused with a message of their own.
  if (!decimalPattern.test(normalizedValue.replace(/^-/, ""))) {
    throw new HttpError(400, `${fieldName} must be a decimal string with up to 2 decimal places or null.`);
  }

  const amount = new Prisma.Decimal(normalizedValue);

  if (amount.greaterThan(largestAmount)) {
    throw new HttpError(400, `${fieldName} must be at most ${largestAmount.toFixed(2)}.`);
  }

  return amount;
};

export const parseServiceId = (value: unknown): string => {
  return parseId(value, "serviceId");
};

const parseLoadedAmounts = (value: unknown, payload: Record<string, unknown>): ServiceAmountChanges => {
  const was = ensureObject(value, "was");
  const changedKeys = serviceAmountKeys.filter((key) => payload[key] !== undefined);

  if (Object.keys(was).some((field) => !changedKeys.some((key) => key === field))) {
    throw new HttpError(400, "was can only have amounts that are also being updated.");
  }

  return Object.fromEntries(changedKeys.map((key) => [key, parseOptionalDecimalField(was[key], `was.${key}`)]));
};

export const parseUpdateServiceInput = (value: unknown): ServiceUpdatePayload => {
  const payload = ensureObject(value, "body");
  const extraFields = Object.keys(payload).filter((field) => !acceptedFields.has(field));

  if (extraFields.length > 0) {
    throw new HttpError(
      400,
      "Only contractedAmount, grossCommission, and deduction can be updated. The server works out what was paid.",
    );
  }

  const contractedAmount = parseOptionalDecimalField(
    payload.contractedAmount,
    "contractedAmount",
  );
  const grossCommission = parseOptionalDecimalField(
    payload.grossCommission,
    "grossCommission",
  );
  const deduction = parseOptionalDecimalField(
    payload.deduction,
    "deduction",
  );

  if (
    contractedAmount === undefined &&
    grossCommission === undefined &&
    deduction === undefined
  ) {
    throw new HttpError(
      400,
      "At least one of contractedAmount, grossCommission, or deduction must be provided.",
    );
  }

  return {
    contractedAmount,
    grossCommission,
    deduction,
    was: parseIfSent(payload, "was", (was) => parseLoadedAmounts(was, payload)),
  };
};
