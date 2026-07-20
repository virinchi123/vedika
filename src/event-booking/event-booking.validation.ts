import { HttpError } from "../auth/http-error.js";
import { EventBookingMode } from "../generated/prisma/enums.js";
import {
  ensureObject,
  ensureRequiredString,
} from "../lib/crud-validation.js";
import { parseCreatedAtCursor, parseCursorPageParams } from "../lib/listing.js";
import { parseOptionalIsoInstantQueryParam } from "../lib/iso-instant.js";
import { normalizeIndianPhoneNumber } from "../lib/phone-number.js";
import type {
  EventBookingListCursor,
  EventBookingPayload,
  UpdateEventBookingInput,
  AddEventBookingServiceProvidersInput,
  ListEventBookingsInput,
} from "./event-booking.service.js";

const parseRequiredDateTime = (value: unknown, fieldName: string): Date => {
  const stringValue = ensureRequiredString(value, fieldName);
  const date = new Date(stringValue);

  if (Number.isNaN(date.getTime())) {
    throw new HttpError(400, `${fieldName} must be a valid ISO-8601 datetime string.`);
  }

  return date;
};

const parseOptionalDateTime = (value: unknown, fieldName: string): Date | null => {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== "string") {
    throw new HttpError(400, `${fieldName} must be a valid ISO-8601 datetime string.`);
  }

  const normalizedValue = value.trim();

  if (normalizedValue === "") {
    return null;
  }

  const date = new Date(normalizedValue);

  if (Number.isNaN(date.getTime())) {
    throw new HttpError(400, `${fieldName} must be a valid ISO-8601 datetime string.`);
  }

  return date;
};

const parseOptionalString = (value: unknown, fieldName: string): string | null => {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== "string") {
    throw new HttpError(400, `${fieldName} must be a string.`);
  }

  const normalizedValue = value.trim();
  return normalizedValue === "" ? null : normalizedValue;
};

const parseRequiredPhoneNumber = (value: unknown, fieldName: string): string => {
  return normalizeIndianPhoneNumber(ensureRequiredString(value, fieldName), fieldName);
};

const parseOptionalPhoneNumber = (value: unknown, fieldName: string): string | null => {
  const phoneNumber = parseOptionalString(value, fieldName);

  return phoneNumber === null
    ? null
    : normalizeIndianPhoneNumber(phoneNumber, fieldName);
};

const dateOnlyPattern = /^\d{4}-\d{2}-\d{2}$/;

const parseRequiredDateOnly = (value: unknown, fieldName: string): Date => {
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

const parseEventBookingListCursor = (value: string): EventBookingListCursor => {
  return parseCreatedAtCursor(value);
};

const startOfUtcDay = (value: Date): Date => {
  return new Date(Date.UTC(
    value.getUTCFullYear(),
    value.getUTCMonth(),
    value.getUTCDate(),
    0,
    0,
    0,
    0,
  ));
};

const startOfNextUtcDay = (value: Date): Date => {
  return new Date(Date.UTC(
    value.getUTCFullYear(),
    value.getUTCMonth(),
    value.getUTCDate() + 1,
    0,
    0,
    0,
    0,
  ));
};

const endOfUtcDay = (value: Date): Date => {
  return new Date(Date.UTC(
    value.getUTCFullYear(),
    value.getUTCMonth(),
    value.getUTCDate(),
    23,
    59,
    59,
    999,
  ));
};

const parseServiceProviderIds = (
  value: unknown,
  fieldName = "serviceProviderIds",
): string[] => {
  if (value === undefined) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw new HttpError(400, `${fieldName} must be an array.`);
  }

  return [...new Set(
    value.map((item, index) => ensureRequiredString(item, `${fieldName}[${index}]`)),
  )];
};

const parseEventBookingMode = (value: unknown): EventBookingMode => {
  const mode = ensureRequiredString(value, "mode");

  if (!Object.values(EventBookingMode).includes(mode as EventBookingMode)) {
    throw new HttpError(400, "mode must be one of PHONE_IN, PHONE_OUT, WALK_IN.");
  }

  return mode as EventBookingMode;
};

const parseRequiredServiceProviderIds = (
  value: unknown,
  fieldName = "serviceProviderIds",
): string[] => {
  if (value === undefined) {
    throw new HttpError(400, `${fieldName} is required.`);
  }

  return parseServiceProviderIds(value, fieldName);
};

const parseEventBookingPayload = (
  value: unknown,
  options?: {
    requireServiceProviderIds?: boolean;
  },
): EventBookingPayload => {
  const payload = ensureObject(value, "body");

  const parsed = {
    mode: parseEventBookingMode(payload.mode),
    eventStatusId: ensureRequiredString(payload.eventStatusId, "eventStatusId"),
    eventTypeId: ensureRequiredString(payload.eventTypeId, "eventTypeId"),
    bookingStart: parseRequiredDateTime(payload.bookingStart, "bookingStart"),
    bookingEnd: parseRequiredDateTime(payload.bookingEnd, "bookingEnd"),
    muhurat: parseOptionalDateTime(payload.muhurat, "muhurat"),
    customerName: ensureRequiredString(payload.customerName, "customerName"),
    phoneNumber1: parseRequiredPhoneNumber(payload.phoneNumber1, "phoneNumber1"),
    phoneNumber2: parseOptionalPhoneNumber(payload.phoneNumber2, "phoneNumber2"),
    phoneNumber3: parseOptionalPhoneNumber(payload.phoneNumber3, "phoneNumber3"),
    referredBy: parseOptionalString(payload.referredBy, "referredBy"),
    serviceProviderIds: options?.requireServiceProviderIds
      ? parseRequiredServiceProviderIds(payload.serviceProviderIds)
      : parseServiceProviderIds(payload.serviceProviderIds),
  };

  if (parsed.bookingEnd.getTime() <= parsed.bookingStart.getTime()) {
    throw new HttpError(400, "bookingEnd must be after bookingStart.");
  }

  return parsed;
};

export const parseEventBookingId = (value: unknown): string => {
  return ensureRequiredString(value, "eventBookingId");
};

const idempotencyKeyPattern = /^[A-Za-z0-9._:-]+$/;

export const parseIdempotencyKey = (value: unknown): string | null => {
  if (value === undefined) {
    return null;
  }

  if (typeof value !== "string" || value.length === 0 || value.length > 255) {
    throw new HttpError(400, "Idempotency-Key must be between 1 and 255 characters.");
  }

  if (!idempotencyKeyPattern.test(value)) {
    throw new HttpError(
      400,
      "Idempotency-Key may contain only letters, numbers, period, underscore, colon, and hyphen.",
    );
  }

  return value;
};

export const parseListEventBookingsInput = (value: unknown): ListEventBookingsInput => {
  const query = ensureObject(value, "query");
  const pageParams = parseCursorPageParams(value, {
    parseCursor: parseEventBookingListCursor,
  });

  const fromDateValue = query.fromDate === undefined
    ? null
    : parseRequiredDateOnly(query.fromDate, "fromDate");
  const toDateValue = query.toDate === undefined
    ? null
    : parseRequiredDateOnly(query.toDate, "toDate");

  if (
    fromDateValue !== null &&
    toDateValue !== null &&
    fromDateValue.getTime() > toDateValue.getTime()
  ) {
    throw new HttpError(400, "fromDate must be less than or equal to toDate.");
  }

  const explicitFromInstant = parseOptionalIsoInstantQueryParam(
    query.fromInstant,
    "fromInstant",
  );
  const explicitBeforeInstant = parseOptionalIsoInstantQueryParam(
    query.beforeInstant,
    "beforeInstant",
  );

  const hasExplicitInstantFilter = explicitFromInstant !== null || explicitBeforeInstant !== null;
  const hasLegacyDateFilter = fromDateValue !== null || toDateValue !== null;

  if (hasExplicitInstantFilter && hasLegacyDateFilter) {
    throw new HttpError(
      400,
      "Use fromInstant/beforeInstant or the legacy fromDate/toDate filters, not both.",
    );
  }

  const fromInstant = explicitFromInstant ?? (
    fromDateValue === null ? null : startOfUtcDay(fromDateValue)
  );
  const beforeInstant = explicitBeforeInstant ?? (
    toDateValue === null ? null : startOfNextUtcDay(toDateValue)
  );

  if (
    fromInstant !== null &&
    beforeInstant !== null &&
    fromInstant.getTime() >= beforeInstant.getTime()
  ) {
    throw new HttpError(400, "fromInstant must be earlier than beforeInstant.");
  }

  return {
    ...pageParams,
    name: parseOptionalString(query.name, "name"),
    bookingEndBoundary: explicitFromInstant !== null
      ? { instant: explicitFromInstant, inclusive: false }
      : fromDateValue === null
        ? null
        : { instant: startOfUtcDay(fromDateValue), inclusive: true },
    bookingStartBoundary: explicitBeforeInstant !== null
      ? { instant: explicitBeforeInstant, inclusive: false }
      : toDateValue === null
        ? null
        : { instant: endOfUtcDay(toDateValue), inclusive: true },
    phoneNumber: parseOptionalPhoneNumber(query.phoneNumber, "phoneNumber"),
  };
};

export const parseCreateEventBookingInput = parseEventBookingPayload;
export const parseUpdateEventBookingInput = (value: unknown): UpdateEventBookingInput => {
  const payload = ensureObject(value, "body");
  if (payload.replaceServiceProviders !== undefined && typeof payload.replaceServiceProviders !== "boolean") {
    throw new HttpError(400, "replaceServiceProviders must be a boolean.");
  }
  return {
    ...parseEventBookingPayload(value, {
    requireServiceProviderIds: true,
    }),
    replaceServiceProviders: payload.replaceServiceProviders === true,
    expectedUpdatedAt: parseRequiredDateTime(
      payload.expectedUpdatedAt,
      "expectedUpdatedAt",
    ),
  };
};

export const parseAddEventBookingServiceProvidersInput = (
  value: unknown,
): AddEventBookingServiceProvidersInput => {
  const payload = ensureObject(value, "body");
  const serviceProviderIdsToAdd = parseRequiredServiceProviderIds(
    payload.serviceProviderIdsToAdd,
    "serviceProviderIdsToAdd",
  );
  if (serviceProviderIdsToAdd.length === 0) {
    throw new HttpError(400, "serviceProviderIdsToAdd must contain at least one id.");
  }
  return {
    serviceProviderIdsToAdd,
    expectedUpdatedAt: parseRequiredDateTime(
      payload.expectedUpdatedAt,
      "expectedUpdatedAt",
    ),
  };
};
