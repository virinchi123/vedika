import { HttpError } from "../auth/http-error.js";
import {
  ensureObject,
  ensureRequiredString,
  parseOptionalBooleanQueryParam,
} from "../lib/crud-validation.js";
import { parseDayRange } from "../lib/date-validation.js";
import { decodeCursor, parseCursorDate, parseCursorPageParams } from "../lib/listing.js";
import type {
  CalendarEventCursor,
  CalendarEventType,
  ListCalendarEventsInput,
} from "./calendar-event.service.js";

const parseCalendarEventType = (
  value: unknown,
  fieldName: string,
): CalendarEventType => {
  if (typeof value !== "string") {
    throw new HttpError(400, `${fieldName} must be one of event_booking, followup.`);
  }

  const normalizedValue = value.trim();

  if (normalizedValue !== "event_booking" && normalizedValue !== "followup") {
    throw new HttpError(400, `${fieldName} must be one of event_booking, followup.`);
  }

  return normalizedValue;
};

const parseCalendarEventCursor = (value: string): CalendarEventCursor => {
  const decodedCursor = decodeCursor<Record<string, unknown>>(value, "cursor");
  const objectId = ensureRequiredString(decodedCursor.objectId, "cursor.objectId");

  return {
    date: parseCursorDate(decodedCursor.date, "cursor"),
    type: parseCalendarEventType(decodedCursor.type, "cursor.type"),
    objectId,
  };
};

export const parseListCalendarEventsInput = (
  value: unknown,
): ListCalendarEventsInput => {
  const query = ensureObject(value, "query");
  const pageParams = parseCursorPageParams(value, {
    parseCursor: parseCalendarEventCursor,
  });

  return {
    ...pageParams,
    ...parseDayRange(query),
    includeDone: parseOptionalBooleanQueryParam(query.includeDone, "includeDone"),
  };
};
