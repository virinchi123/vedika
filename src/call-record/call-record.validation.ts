import { parseOptionalString } from "../auth/auth.validation.js";
import { HttpError } from "../auth/http-error.js";
import { ensureRequiredString, ensureObject } from "../lib/crud-validation.js";
import { parseCursorPageParams, parseOccurredAtCursor } from "../lib/listing.js";
import { normalizeIndianPhoneNumber } from "../lib/phone-number.js";
import type {
  CallRecordCustomerInteractionAssociationInput,
  CallRecordCustomerInteractionClaimInput,
  CallRecordListCursor,
  ListCallRecordsInput,
} from "./call-record.service.js";
import {
  callRecordTimeZone,
  getCalendarDateInTimeZone,
  type CallRecordSyncInput,
  type CalendarDate,
} from "./call-record-sync.js";

const parseOptionalPhoneNumber = (value: unknown, fieldName: string): string | null => {
  const normalizedValue = parseOptionalString(value, {
    fieldName,
  });

  return normalizedValue === null ? null : normalizeIndianPhoneNumber(normalizedValue, fieldName);
};

const parseCallRecordListCursor = (value: string): CallRecordListCursor => {
  return parseOccurredAtCursor(value);
};

const assertExactFields = (
  payload: Record<string, unknown>,
  allowedFields: readonly string[],
): void => {
  const allowed = new Set(allowedFields);
  const unexpectedFields = Object.keys(payload).filter((field) => !allowed.has(field));

  if (unexpectedFields.length > 0) {
    throw new HttpError(
      400,
      `body contains unsupported field${unexpectedFields.length === 1 ? "" : "s"}: ${unexpectedFields.join(", ")}.`,
    );
  }
};

export const parseCallRecordId = (value: unknown): string => {
  return ensureRequiredString(value, "callRecordId");
};

const parseDateOnly = (value: unknown): CalendarDate => {
  if (typeof value !== "string") {
    throw new HttpError(400, "fromDate must be a string.");
  }

  if (!value) {
    throw new HttpError(400, "fromDate is required.");
  }

  const fromDate = value;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fromDate);

  if (match === null || match[0] !== fromDate) {
    throw new HttpError(400, "fromDate must be a valid date in YYYY-MM-DD format.");
  }

  const [, yearString, monthString, dayString] = match;
  const date = new Date(Date.UTC(Number(yearString), Number(monthString) - 1, Number(dayString)));

  if (
    date.getUTCFullYear() !== Number(yearString) ||
    date.getUTCMonth() !== Number(monthString) - 1 ||
    date.getUTCDate() !== Number(dayString)
  ) {
    throw new HttpError(400, "fromDate must be a valid date in YYYY-MM-DD format.");
  }

  return { year: Number(yearString), month: Number(monthString), day: Number(dayString) };
};

const compareDate = (left: CalendarDate, right: CalendarDate): number =>
  Date.UTC(left.year, left.month - 1, left.day) - Date.UTC(right.year, right.month - 1, right.day);

const subtractOneCalendarYear = (date: CalendarDate): CalendarDate => {
  const year = date.year - 1;
  const lastDayOfMonth = new Date(Date.UTC(year, date.month, 0)).getUTCDate();
  return { year, month: date.month, day: Math.min(date.day, lastDayOfMonth) };
};

export const parseCallRecordSyncInput = (value: unknown): CallRecordSyncInput => {
  const payload = ensureObject(value, "body");
  assertExactFields(payload, ["fromDate"]);
  const fromDate = parseDateOnly(payload.fromDate);
  const today = getCalendarDateInTimeZone(callRecordTimeZone);

  if (compareDate(fromDate, today) > 0) {
    throw new HttpError(400, "fromDate must not be in the future.");
  }

  if (compareDate(fromDate, subtractOneCalendarYear(today)) < 0) {
    throw new HttpError(400, "fromDate must not be more than one year ago.");
  }

  return { fromDate };
};

export const parseListCallRecordsInput = (value: unknown): ListCallRecordsInput => {
  const query = ensureObject(value, "query");
  const pageParams = parseCursorPageParams(value, {
    parseCursor: parseCallRecordListCursor,
  });

  const customerInteractionId = parseOptionalString(query.customerInteractionId, {
    fieldName: "customerInteractionId",
  });
  const unlinkedOnly = (() => {
    if (query.unlinkedOnly === undefined || query.unlinkedOnly === "") return false;
    if (query.unlinkedOnly === "true") return true;
    if (query.unlinkedOnly === "false") return false;
    throw new HttpError(400, "unlinkedOnly must be a boolean.");
  })();
  if (customerInteractionId !== null && unlinkedOnly) {
    throw new HttpError(
      400,
      "customerInteractionId and unlinkedOnly cannot be used together.",
    );
  }

  return {
    ...pageParams,
    phoneNumber: parseOptionalPhoneNumber(query.phoneNumber, "phoneNumber"),
    customerInteractionId,
    unlinkedOnly,
  };
};

export const parseCallRecordCustomerInteractionAssociationInput = (
  value: unknown,
): CallRecordCustomerInteractionAssociationInput => {
  const payload = ensureObject(value, "body");
  assertExactFields(payload, [
    "customerInteractionId",
    "expectedCustomerInteractionId",
  ]);

  return {
    customerInteractionId: parseRequiredNullableAssociationId(
      payload,
      "customerInteractionId",
    ),
    expectedCustomerInteractionId: parseRequiredNullableAssociationId(
      payload,
      "expectedCustomerInteractionId",
    ),
  };
};

const parseRequiredNullableAssociationId = (
  payload: Record<string, unknown>,
  fieldName: "customerInteractionId" | "expectedCustomerInteractionId",
): string | null => {
  if (!Object.prototype.hasOwnProperty.call(payload, fieldName)) {
    throw new HttpError(400, `${fieldName} is required.`);
  }
  return parseOptionalString(payload[fieldName], { fieldName });
};

export const parseCallRecordCustomerInteractionClaimInput = (
  value: unknown,
): CallRecordCustomerInteractionClaimInput => {
  const payload = ensureObject(value, "body");
  assertExactFields(payload, ["expectedCustomerInteractionId"]);
  return {
    expectedCustomerInteractionId: parseRequiredNullableAssociationId(
      payload,
      "expectedCustomerInteractionId",
    ),
  };
};
