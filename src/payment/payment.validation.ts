import { Prisma } from "../generated/prisma/client.js";
import { PaymentMode } from "../generated/prisma/enums.js";
import { HttpError } from "../auth/http-error.js";
import {
  ensureObject,
  ensureRequiredString,
  parseId,
  parseOptionalId,
} from "../lib/crud-validation.js";
import { parseCreatedAtCursor, parseCursorPageParams } from "../lib/listing.js";
import { assertAmountFits, type PaidTotalKind } from "./paid-totals.js";
import type {
  ListPaymentsInput,
  PaymentCreatePayload,
  PaymentListCursor,
  PaymentUpdatePayload,
} from "./payment.service.js";

export const decimalPattern = /^\d+(?:\.\d{1,2})?$/;
const dateOnlyPattern = /^\d{4}-\d{2}-\d{2}$/;
const requestIdPattern = /^[A-Za-z0-9-]{8,100}$/;

const parsePaymentMode = (value: unknown): PaymentMode => {
  const normalizedValue = ensureRequiredString(value, "mode");

  if (!Object.values(PaymentMode).includes(normalizedValue as PaymentMode)) {
    throw new HttpError(400, "mode must be one of CASH, BANK_TRANSFER, UPI.");
  }

  return normalizedValue as PaymentMode;
};

const parseAmount = (value: unknown): Prisma.Decimal => {
  const stringValue = ensureRequiredString(value, "amount");

  if (!decimalPattern.test(stringValue)) {
    throw new HttpError(400, "amount must be a decimal string with up to 2 decimal places.");
  }

  const amount = new Prisma.Decimal(stringValue);

  if (amount.lessThanOrEqualTo(0)) {
    throw new HttpError(400, "amount must be greater than 0.");
  }

  assertAmountFits(amount);

  return amount;
};

const parseKind = (value: unknown): PaidTotalKind => {
  if (value !== "CUSTOMER" && value !== "COMMISSION") {
    throw new HttpError(400, "kind must be one of CUSTOMER, COMMISSION.");
  }

  return value;
};

const parseRequestId = (value: unknown): string => {
  if (typeof value !== "string" || !requestIdPattern.test(value)) {
    throw new HttpError(400, "requestId must be 8 to 100 letters, digits or hyphens.");
  }

  return value;
};

const parseDateOnly = (value: unknown, fieldName: string): Date => {
  const stringValue = ensureRequiredString(value, fieldName);

  if (!dateOnlyPattern.test(stringValue)) {
    throw new HttpError(400, `${fieldName} must be a valid date in YYYY-MM-DD format.`);
  }

  const [yearString, monthString, dayString] = stringValue.split("-");
  const year = Number(yearString);
  const month = Number(monthString);
  const day = Number(dayString);
  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new HttpError(400, `${fieldName} must be a valid date in YYYY-MM-DD format.`);
  }

  return date;
};

const parsePaymentDetails = (payload: Record<string, unknown>) => ({
  mode: parsePaymentMode(payload.mode),
  date: parseDateOnly(payload.date, "date"),
  serviceId: parseId(payload.serviceId, "serviceId"),
  paymentProofFileId: parseOptionalId(payload.paymentProofFileId, "paymentProofFileId"),
});

const parsePaymentListCursor = (value: string): PaymentListCursor => {
  return parseCreatedAtCursor(value);
};

export const parsePaymentId = (value: unknown): string => {
  return parseId(value, "paymentId");
};

export const parseCreatePaymentInput = (value: unknown): PaymentCreatePayload => {
  const payload = ensureObject(value, "body");

  // Older app versions send neither. They get this message whatever else is wrong.
  if ((payload.kind ?? null) === null || (payload.requestId ?? null) === null) {
    throw new HttpError(400, "Update the app to record payments.");
  }

  return {
    ...parsePaymentDetails(payload),
    amount: parseAmount(payload.amount),
    kind: parseKind(payload.kind),
    requestId: parseRequestId(payload.requestId),
  };
};

export const parseUpdatePaymentInput = (value: unknown): PaymentUpdatePayload => {
  const payload = ensureObject(value, "body");

  return {
    ...parsePaymentDetails(payload),
    amount: payload.amount === undefined ? undefined : parseAmount(payload.amount),
  };
};

export const parseListPaymentsInput = (value: unknown): ListPaymentsInput => {
  const query = ensureObject(value, "query");
  const pageParams = parseCursorPageParams(value, {
    parseCursor: parsePaymentListCursor,
  });

  return {
    ...pageParams,
    serviceId: parseOptionalId(query.serviceId, "serviceId"),
  };
};
