import { parseOptionalString } from "../auth/auth.validation.js";
import { HttpError } from "../auth/http-error.js";
import { CustomerInteractionType } from "../generated/prisma/enums.js";
import {
  ensureObject,
  ensureRequiredString,
  parseId,
  parseIds,
  parseIfSent,
  parseOptionalBooleanQueryParam,
  parseOptionalId,
} from "../lib/crud-validation.js";
import { parseCursorPageParams, parseOccurredAtCursor } from "../lib/listing.js";
import { callStates, type CallPeriod, type CallState } from "./call-list.js";
import type {
  CreateCustomerInteractionInput,
  CustomerInteractionEventBookingReplacementInput,
  CustomerInteractionIgnoreInput,
  CustomerInteractionListCursor,
  ListCustomerInteractionsInput,
  UpdateCustomerInteractionInput,
  VoiceNoteInput,
} from "./customer-interaction.service.js";

const parseRequiredDateTime = (value: unknown, fieldName: string): Date => {
  if (typeof value !== "string") {
    throw new HttpError(400, `${fieldName} must be a valid ISO-8601 datetime string.`);
  }

  const normalizedValue = value.trim();

  if (!normalizedValue) {
    throw new HttpError(400, `${fieldName} is required.`);
  }

  const date = new Date(normalizedValue);

  if (Number.isNaN(date.getTime())) {
    throw new HttpError(400, `${fieldName} must be a valid ISO-8601 datetime string.`);
  }

  return date;
};

const parseInteractionType = (value: unknown): CustomerInteractionType => {
  if (typeof value !== "string") {
    throw new HttpError(
      400,
      "interactionType must be one of WALK_IN, PHONE_IN, PHONE_OUT, MISSED_CALL.",
    );
  }

  const normalizedValue = value.trim();

  if (
    !Object.values(CustomerInteractionType).includes(
      normalizedValue as CustomerInteractionType,
    )
  ) {
    throw new HttpError(
      400,
      "interactionType must be one of WALK_IN, PHONE_IN, PHONE_OUT, MISSED_CALL.",
    );
  }

  return normalizedValue as CustomerInteractionType;
};

const parseRequiredEventBookingIds = (value: unknown): string[] => {
  if (value === undefined) {
    throw new HttpError(400, "eventBookingIds must be an array.");
  }

  return parseIds(value, "eventBookingIds");
};

const parseVoiceNoteInput = (value: unknown): VoiceNoteInput => {
  const payload = ensureObject(value, "voiceNote");

  return {
    gcsPath: ensureRequiredString(payload.gcsPath, "voiceNote.gcsPath"),
    extension: ensureRequiredString(payload.extension, "voiceNote.extension"),
    originalName: parseOptionalString(payload.originalName, {
      fieldName: "voiceNote.originalName",
    }),
  };
};

const parseCreateVoiceNoteInput = (value: unknown): VoiceNoteInput | undefined => {
  if (value === undefined) {
    return undefined;
  }

  return parseVoiceNoteInput(value);
};

const parseUpdateVoiceNoteInput = (
  value: unknown,
): VoiceNoteInput | null | undefined => {
  if (value === undefined) {
    return undefined;
  }

  if (value === null) {
    return null;
  }

  return parseVoiceNoteInput(value);
};

const parseOptionalBoolean = (value: unknown, fieldName: string): boolean => {
  if (value === undefined) {
    return false;
  }

  if (typeof value !== "boolean") {
    throw new HttpError(400, `${fieldName} must be a boolean.`);
  }

  return value;
};

const parseCreateCustomerInteractionPayload = (
  payload: Record<string, unknown>,
): CreateCustomerInteractionInput => {
  if ("clearVoiceNote" in payload) {
    throw new HttpError(
      400,
      "clearVoiceNote is only allowed when updating a customer interaction.",
    );
  }

  const interactionType = parseInteractionType(payload.interactionType);
  const voiceNote = parseCreateVoiceNoteInput(payload.voiceNote);

  return {
    interactionType,
    occurredAt: parseRequiredDateTime(payload.occurredAt, "occurredAt"),
    eventBookingIds: parseIds(payload.eventBookingIds, "eventBookingIds"),
    voiceNote,
  };
};

const parseUpdateCustomerInteractionPayload = (
  payload: Record<string, unknown>,
): UpdateCustomerInteractionInput => {
  const interactionType = parseInteractionType(payload.interactionType);
  const voiceNote = parseUpdateVoiceNoteInput(payload.voiceNote);
  const clearVoiceNote = parseOptionalBoolean(
    payload.clearVoiceNote,
    "clearVoiceNote",
  );

  if (clearVoiceNote && voiceNote !== undefined && voiceNote !== null) {
    throw new HttpError(
      400,
      "clearVoiceNote cannot be true when voiceNote is provided.",
    );
  }

  return {
    interactionType,
    occurredAt: parseRequiredDateTime(payload.occurredAt, "occurredAt"),
    eventBookingIds: parseIfSent(payload, "eventBookingIds", parseIds),
    voiceNote,
    clearVoiceNote,
  };
};

const parseCustomerInteractionListCursor = (
  value: string,
): CustomerInteractionListCursor => {
  return parseOccurredAtCursor(value);
};

type CalendarDate = {
  year: number;
  month: number;
  day: number;
};

const indiaUtcOffsetMilliseconds = 5.5 * 60 * 60 * 1000;

const parseDateOnly = (value: unknown, fieldName: string): CalendarDate => {
  if (typeof value !== "string") {
    throw new HttpError(400, `${fieldName} must be a string.`);
  }

  if (!value) {
    throw new HttpError(400, `${fieldName} is required.`);
  }

  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);

  if (match === null || match[0] !== value) {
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

const addCalendarDays = (date: CalendarDate, days: number): CalendarDate => {
  const result = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return {
    year: result.getUTCFullYear(),
    month: result.getUTCMonth() + 1,
    day: result.getUTCDate(),
  };
};

const getStartOfIndiaCalendarDate = ({ year, month, day }: CalendarDate): Date =>
  new Date(Date.UTC(year, month - 1, day) - indiaUtcOffsetMilliseconds);

const getEndOfIndiaCalendarDate = (date: CalendarDate): Date =>
  getStartOfIndiaCalendarDate(addCalendarDays(date, 1));

const assertDatesInOrder = (fromDate: CalendarDate, toDate: CalendarDate): void => {
  if (compareDate(fromDate, toDate) > 0) {
    throw new HttpError(400, "fromDate must be less than or equal to toDate.");
  }
};

const filtersReplacedByState = ["ignored", "unlinkedOnly", "eventBookingId"];

const parseCallState = (query: Record<string, unknown>): CallState | null => {
  if (query.state === undefined) {
    return null;
  }

  const state = callStates.find((each) => each === query.state);

  if (state === undefined) {
    throw new HttpError(400, `state must be one of ${callStates.join(", ")}.`);
  }

  if (filtersReplacedByState.some((name) => query[name] !== undefined)) {
    throw new HttpError(400, "state cannot be used together with ignored, unlinkedOnly or eventBookingId.");
  }

  return state;
};

const parseNullableBooleanQueryParam = (
  value: unknown,
  fieldName: string,
): boolean | null => {
  if (value === undefined || value === null) {
    return null;
  }

  if (Array.isArray(value) || typeof value !== "string") {
    throw new HttpError(400, `${fieldName} must be a boolean.`);
  }

  const normalizedValue = value.trim().toLowerCase();

  if (normalizedValue === "true") {
    return true;
  }

  if (normalizedValue === "false") {
    return false;
  }

  throw new HttpError(400, `${fieldName} must be a boolean.`);
};

const parseRequiredBoolean = (value: unknown, fieldName: string): boolean => {
  if (typeof value !== "boolean") {
    throw new HttpError(400, `${fieldName} must be a boolean.`);
  }

  return value;
};

export const parseListCustomerInteractionsInput = (
  value: unknown,
): ListCustomerInteractionsInput => {
  const query = ensureObject(value, "query");
  const pageParams = parseCursorPageParams(value, {
    parseCursor: parseCustomerInteractionListCursor,
  });

  const eventBookingId = parseOptionalId(query.eventBookingId, "eventBookingId");
  const fromDate = query.fromDate === undefined ? null : parseDateOnly(query.fromDate, "fromDate");
  const ignored = parseNullableBooleanQueryParam(query.ignored, "ignored");
  const state = parseCallState(query);
  const toDate = query.toDate === undefined ? null : parseDateOnly(query.toDate, "toDate");
  const unlinkedOnly = parseOptionalBooleanQueryParam(
    query.unlinkedOnly,
    "unlinkedOnly",
  );

  if (eventBookingId !== null && unlinkedOnly) {
    throw new HttpError(
      400,
      "eventBookingId and unlinkedOnly cannot be used together.",
    );
  }

  if (fromDate !== null && toDate !== null) {
    assertDatesInOrder(fromDate, toDate);
  }

  return {
    ...pageParams,
    eventBookingId,
    fromDate: fromDate === null ? null : getStartOfIndiaCalendarDate(fromDate),
    ignored,
    state,
    toDate: toDate === null ? null : getEndOfIndiaCalendarDate(toDate),
    unlinkedOnly,
  };
};

export const parseCallPeriod = (value: unknown): CallPeriod => {
  const query = ensureObject(value, "query");
  const fromDate = parseDateOnly(query.fromDate, "fromDate");
  const toDate = parseDateOnly(query.toDate, "toDate");
  assertDatesInOrder(fromDate, toDate);

  return { from: getStartOfIndiaCalendarDate(fromDate), before: getEndOfIndiaCalendarDate(toDate) };
};

export const parseCustomerInteractionId = (value: unknown): string => {
  return parseId(value, "customerInteractionId");
};

export const parseCreateCustomerInteractionInput = (
  value: unknown,
): CreateCustomerInteractionInput => {
  return parseCreateCustomerInteractionPayload(ensureObject(value, "body"));
};

export const parseUpdateCustomerInteractionInput = (
  value: unknown,
): UpdateCustomerInteractionInput => {
  return parseUpdateCustomerInteractionPayload(ensureObject(value, "body"));
};

export const parseIgnoreCustomerInteractionInput = (
  value: unknown,
): CustomerInteractionIgnoreInput => {
  const payload = ensureObject(value, "body");

  return {
    ignored: parseRequiredBoolean(payload.ignored, "ignored"),
  };
};

export const parseReplaceCustomerInteractionEventBookingsInput = (
  value: unknown,
): CustomerInteractionEventBookingReplacementInput => {
  const payload = ensureObject(value, "body");

  return {
    eventBookingIds: parseRequiredEventBookingIds(payload.eventBookingIds),
  };
};
