import { parseOptionalString } from "../auth/auth.validation.js";
import { HttpError } from "../auth/http-error.js";
import { ensureRequiredString, ensureObject } from "../lib/crud-validation.js";
import { parseCursorPageParams, parseOccurredAtCursor } from "../lib/listing.js";
import { normalizeIndianPhoneNumber } from "../lib/phone-number.js";
import type {
  CallRecordListCursor,
  ListCallRecordsInput,
} from "./call-record.service.js";
import {
  addCalendarDays,
  callRecordTimeZone,
  callRecordUtcOffsetMilliseconds,
  getCalendarDateInTimeZone,
  getStartOfCalendarDateAtUtcOffset,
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

export const parseCallRecordId = (value: unknown): string => {
  return ensureRequiredString(value, "callRecordId");
};

const parseDateOnly = (value: unknown, fieldName: string): CalendarDate => {
  if (typeof value !== "string") {
    throw new HttpError(400, `${fieldName} must be a string.`);
  }

  if (!value) {
    throw new HttpError(400, `${fieldName} is required.`);
  }

  const fromDate = value;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fromDate);

  if (match === null || match[0] !== fromDate) {
    throw new HttpError(400, `${fieldName} must be a valid date in YYYY-MM-DD format.`);
  }

  const [, yearString, monthString, dayString] = match;
  const date = new Date(Date.UTC(Number(yearString), Number(monthString) - 1, Number(dayString)));

  if (
    date.getUTCFullYear() !== Number(yearString) ||
    date.getUTCMonth() !== Number(monthString) - 1 ||
    date.getUTCDate() !== Number(dayString)
  ) {
    throw new HttpError(400, `${fieldName} must be a valid date in YYYY-MM-DD format.`);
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
  const fromDate = parseDateOnly(payload.fromDate, "fromDate");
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

  const fromDate = query.fromDate === undefined ? null : parseDateOnly(query.fromDate, "fromDate");
  const toDate = query.toDate === undefined ? null : parseDateOnly(query.toDate, "toDate");

  if (fromDate !== null && toDate !== null && compareDate(fromDate, toDate) > 0) {
    throw new HttpError(400, "fromDate must be less than or equal to toDate.");
  }

  return {
    ...pageParams,
    phoneNumber: parseOptionalPhoneNumber(query.phoneNumber, "phoneNumber"),
    fromDate: fromDate === null
      ? null
      : getStartOfCalendarDateAtUtcOffset(fromDate, callRecordUtcOffsetMilliseconds),
    toDate: toDate === null
      ? null
      : getStartOfCalendarDateAtUtcOffset(
          addCalendarDays(toDate, 1),
          callRecordUtcOffsetMilliseconds,
        ),
  };
};
