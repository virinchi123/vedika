import { HttpError } from "../auth/http-error.js";
import { EventBookingMode } from "../generated/prisma/enums.js";
import {
  ensureObject,
  ensureRequiredString,
  parseId,
  parseIds,
  parseIfSent,
  parseOptionalText,
  parseRequiredText,
} from "../lib/crud-validation.js";
import {
  parseDay,
  parseOptionalDateTime,
  parseOptionalDayRange,
  parseRequiredDateTime,
} from "../lib/date-validation.js";
import { parseCreatedAtCursor, parseCursorPageParams, wholeListMaxLimit } from "../lib/listing.js";
import { bookingStartPaging, type ListBookedServicesInput } from "./booked-services.js";
import type {
  EventBookingListCursor,
  EventBookingPayload,
  EventBookingUpdatePayload,
  ListEventBookingsInput,
} from "./event-booking.service.js";
import type { EventForCallPayload } from "./event-for-call.js";
import type { EventSearchInput } from "./event-search.js";
import { hasLetterOrDigit } from "./name-match.js";

const parseEventBookingListCursor = (value: string): EventBookingListCursor => {
  return parseCreatedAtCursor(value);
};

export const parseEventBookingMode = (value: unknown): EventBookingMode => {
  const mode = ensureRequiredString(value, "mode");

  if (!Object.values(EventBookingMode).includes(mode as EventBookingMode)) {
    throw new HttpError(400, "mode must be one of PHONE_IN, WALK_IN, PHONE_OUT.");
  }

  return mode as EventBookingMode;
};

const parseRequiredServiceProviderIds = (value: unknown): string[] => {
  if (value === undefined) {
    throw new HttpError(400, "serviceProviderIds is required.");
  }

  return parseIds(value, "serviceProviderIds");
};

const parseEventStatusId = (value: unknown): string => {
  return parseId(value, "eventStatusId");
};

// The fields that all requests to save an event read in the same way.
const parseCommonFields = (
  payload: Record<string, unknown>,
): Omit<EventBookingPayload, "mode" | "eventStatusId" | "serviceProviderIds"> => {
  return {
    eventTypeId: parseId(payload.eventTypeId, "eventTypeId"),
    bookingStart: parseRequiredDateTime(payload.bookingStart, "bookingStart"),
    bookingEnd: parseRequiredDateTime(payload.bookingEnd, "bookingEnd"),
    muhurat: parseOptionalDateTime(payload.muhurat, "muhurat"),
    customerName: parseRequiredText(payload.customerName, "customerName"),
    phoneNumber1: parseRequiredText(payload.phoneNumber1, "phoneNumber1"),
    phoneNumber2: parseOptionalText(payload.phoneNumber2, "phoneNumber2"),
    phoneNumber3: parseOptionalText(payload.phoneNumber3, "phoneNumber3"),
    referredBy: parseOptionalText(payload.referredBy, "referredBy"),
  };
};

export const parseEventBookingId = (value: unknown): string => {
  return parseId(value, "eventBookingId");
};

export const parseListEventBookingsInput = (value: unknown): ListEventBookingsInput => {
  const query = ensureObject(value, "query");
  const pageParams = parseCursorPageParams(value, {
    maxLimit: wholeListMaxLimit,
    parseCursor: parseEventBookingListCursor,
  });

  return {
    ...pageParams,
    name: parseOptionalText(query.name, "name"),
    ...parseOptionalDayRange(query),
    phoneNumber: parseOptionalText(query.phoneNumber, "phoneNumber"),
  };
};

export const parseListBookedServicesInput = (value: unknown): ListBookedServicesInput =>
  parseCursorPageParams(value, { maxLimit: wholeListMaxLimit, parseCursor: bookingStartPaging.parseCursor });

const parseNewEventFields = (payload: Record<string, unknown>): Omit<EventBookingPayload, "mode"> => {
  return {
    ...parseCommonFields(payload),
    eventStatusId: parseEventStatusId(payload.eventStatusId),
    serviceProviderIds: parseIds(payload.serviceProviderIds, "serviceProviderIds"),
  };
};

export const parseCreateEventBookingInput = (value: unknown): EventBookingPayload => {
  const payload = ensureObject(value, "body");

  return {
    mode: parseEventBookingMode(payload.mode),
    ...parseNewEventFields(payload),
  };
};

const uuidPattern = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const parseRequestId = (value: unknown): string => {
  if (typeof value !== "string" || !uuidPattern.test(value)) {
    throw new HttpError(400, "requestId must be a UUID.");
  }

  return value.toLowerCase();
};

// Without a mode: the event gets that of the call.
export const parseCreateEventForCallInput = (value: unknown): EventForCallPayload => {
  const payload = ensureObject(value, "body");

  return {
    requestId: parseRequestId(payload.requestId),
    ...parseNewEventFields(payload),
  };
};

export const parseUpdateEventBookingInput = (value: unknown): EventBookingUpdatePayload => {
  const payload = ensureObject(value, "body");

  return {
    mode: parseEventBookingMode(payload.mode),
    ...parseCommonFields(payload),
    eventStatusId: payload.eventStatusId === undefined ? undefined : parseEventStatusId(payload.eventStatusId),
    serviceProviderIds: parseRequiredServiceProviderIds(payload.serviceProviderIds),
  };
};

export const parseChangeEventBookingStatusInput = (value: unknown): string => {
  return parseEventStatusId(ensureObject(value, "body").eventStatusId);
};

const maxSearchNameLength = 60;

const parseSearchName = (value: unknown, fieldName: string): string => {
  if (typeof value !== "string") {
    throw new HttpError(400, `${fieldName} must be a string.`);
  }

  const name = value.trim();

  if (name.length > maxSearchNameLength) {
    throw new HttpError(400, `The name must be ${maxSearchNameLength} characters or fewer.`);
  }

  if (!hasLetterOrDigit(name)) {
    throw new HttpError(400, "The name needs at least one letter or digit.");
  }

  return name;
};

const parsePage = (value: unknown, fieldName: string): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new HttpError(400, `${fieldName} must be a whole number from 1.`);
  }

  return value;
};

export const parseSearchEventsInput = (value: unknown): EventSearchInput => {
  const body = ensureObject(value, "body");

  if (body.day !== undefined && body.name !== undefined) {
    throw new HttpError(400, "Search by day or by name, not by both.");
  }

  return {
    day: parseIfSent(body, "day", parseDay),
    name: parseIfSent(body, "name", parseSearchName),
    page: parseIfSent(body, "page", parsePage) ?? 1,
  };
};
