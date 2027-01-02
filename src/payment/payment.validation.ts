import { Prisma } from "../generated/prisma/client.js";
import { PaymentMode } from "../generated/prisma/enums.js";
import { HttpError } from "../auth/http-error.js";
import {
  ensureObject,
  ensureRequiredString,
  parseChoice,
  parseId,
  parseIfSent,
  parseOptionalId,
} from "../lib/crud-validation.js";
import { parseDateOnly, parseRequiredDateTime } from "../lib/date-validation.js";
import { createdAtPaging, parseCursorPageParams } from "../lib/listing.js";
import { decimalPattern } from "../lib/money.js";
import { assertAmountFits, paidTotalKinds } from "./paid-totals.js";
import type {
  ListPaymentsInput,
  PaymentCreatePayload,
  PaymentListCursor,
  PaymentUpdatePayload,
} from "./payment.service.js";

const requestIdPattern = /^[A-Za-z0-9-]{8,100}$/;

const parsePaymentMode = (value: unknown): PaymentMode =>
  parseChoice(ensureRequiredString(value, "mode"), "mode", Object.values(PaymentMode));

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

const parseRequestId = (value: unknown): string => {
  if (typeof value !== "string" || !requestIdPattern.test(value)) {
    throw new HttpError(400, "requestId must be 8 to 100 letters, digits or hyphens.");
  }

  return value;
};

const parsePaymentDetails = (payload: Record<string, unknown>) => ({
  mode: parsePaymentMode(payload.mode),
  date: parseDateOnly(payload.date, "date"),
  serviceId: parseId(payload.serviceId, "serviceId"),
  paymentProofFileId: parseOptionalId(payload.paymentProofFileId, "paymentProofFileId"),
});

const parsePaymentListCursor = (value: string): PaymentListCursor => {
  return createdAtPaging.parseCursor(value);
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
    kind: parseChoice(payload.kind, "kind", paidTotalKinds),
    requestId: parseRequestId(payload.requestId),
  };
};

export const parseUpdatePaymentInput = (value: unknown): PaymentUpdatePayload => {
  const payload = ensureObject(value, "body");

  return {
    ...parsePaymentDetails(payload),
    amount: payload.amount === undefined ? undefined : parseAmount(payload.amount),
    baseUpdatedAt: parseIfSent(payload, "baseUpdatedAt", parseRequiredDateTime),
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
    eventBookingId: parseOptionalId(query.eventBookingId, "eventBookingId"),
  };
};
