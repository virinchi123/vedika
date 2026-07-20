import { HttpError } from "../auth/http-error.js";
import {
  createCrudValidators,
  ensureObject,
  ensureRequiredString,
} from "../lib/crud-validation.js";
import { parseCreatedAtCursor } from "../lib/listing.js";
import type {
  EventTypeListCursor,
  EventTypePayload,
  ListEventTypesInput,
  UpdateEventTypeInput,
} from "./event-type.service.js";

const parseRequiredDateTime = (value: unknown, fieldName: string): Date => {
  const stringValue = ensureRequiredString(value, fieldName);
  const parsed = new Date(stringValue);
  if (Number.isNaN(parsed.getTime())) {
    throw new HttpError(400, `${fieldName} must be a valid ISO-8601 datetime string.`);
  }
  return parsed;
};

const parseEventTypePayload = (payload: Record<string, unknown>) => {
  return {
    name: ensureRequiredString(payload.name, "name"),
  };
};

const parseEventTypeListCursor = (value: string): EventTypeListCursor => {
  return parseCreatedAtCursor(value);
};

const eventTypeValidators = createCrudValidators<EventTypePayload, EventTypeListCursor>({
  idFieldName: "eventTypeId",
  parseCursor: parseEventTypeListCursor,
  parseCreateBody: parseEventTypePayload,
});

export const parseEventTypeId = eventTypeValidators.parseId;
export const parseListEventTypesInput: (value: unknown) => ListEventTypesInput =
  eventTypeValidators.parseListInput;
export const parseCreateEventTypeInput = eventTypeValidators.parseCreateInput;
export const parseUpdateEventTypeInput = (value: unknown): UpdateEventTypeInput => {
  const payload = ensureObject(value, "body");
  return {
    ...parseEventTypePayload(payload),
    expectedUpdatedAt: parseRequiredDateTime(payload.expectedUpdatedAt, "expectedUpdatedAt"),
  };
};
