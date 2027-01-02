import { parseOptionalString } from "../auth/auth.validation.js";
import { HttpError } from "../auth/http-error.js";
import { ensureObject, parseId } from "../lib/crud-validation.js";
import { parseDay, parseOptionalDayRange } from "../lib/date-validation.js";
import { addMonths, getDayInIndia } from "../lib/day-in-india.js";
import { occurredAtPaging, parseCursorPageParams } from "../lib/listing.js";
import { normalizeIndianPhoneNumber } from "../lib/phone-number.js";
import type {
  CallRecordListCursor,
  ListCallRecordsInput,
} from "./call-record.service.js";
import type { CallRecordSyncInput } from "./call-record-sync.js";

const parseOptionalPhoneNumber = (value: unknown, fieldName: string): string | null => {
  const normalizedValue = parseOptionalString(value, {
    fieldName,
  });

  return normalizedValue === null ? null : normalizeIndianPhoneNumber(normalizedValue, fieldName);
};

const parseCallRecordListCursor = (value: string): CallRecordListCursor => {
  return occurredAtPaging.parseCursor(value);
};

export const parseCallRecordId = (value: unknown): string => {
  return parseId(value, "callRecordId");
};

export const parseCallRecordSyncInput = (value: unknown): CallRecordSyncInput => {
  const payload = ensureObject(value, "body");
  const fromDate = parseDay(payload.fromDate, "fromDate");
  const today = getDayInIndia(new Date());

  if (fromDate > today) {
    throw new HttpError(400, "fromDate must not be in the future.");
  }

  if (fromDate < addMonths(today, -12)) {
    throw new HttpError(400, "fromDate must not be more than one year ago.");
  }

  return { fromDate };
};

export const parseListCallRecordsInput = (value: unknown): ListCallRecordsInput => {
  const query = ensureObject(value, "query");
  const pageParams = parseCursorPageParams(value, {
    parseCursor: parseCallRecordListCursor,
  });

  const { from, before } = parseOptionalDayRange(query);

  return {
    ...pageParams,
    phoneNumber: parseOptionalPhoneNumber(query.phoneNumber, "phoneNumber"),
    fromDate: from,
    toDate: before,
  };
};
