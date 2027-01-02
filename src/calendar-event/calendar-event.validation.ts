import {
  ensureObject,
  ensureRequiredString,
  parseOptionalBooleanQueryParam,
  parseTrimmedChoice,
} from "../lib/crud-validation.js";
import { parseDayRange } from "../lib/date-validation.js";
import { decodeCursor, parseCursorDate, parseCursorPageParams } from "../lib/listing.js";
import {
  calendarEventTypes,
  type CalendarEventCursor,
  type ListCalendarEventsInput,
} from "./calendar-event.service.js";

const parseCalendarEventCursor = (value: string): CalendarEventCursor => {
  const decodedCursor = decodeCursor<Record<string, unknown>>(value, "cursor");
  const objectId = ensureRequiredString(decodedCursor.objectId, "cursor.objectId");

  return {
    date: parseCursorDate(decodedCursor.date, "cursor"),
    type: parseTrimmedChoice(decodedCursor.type, "cursor.type", calendarEventTypes),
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
