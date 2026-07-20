import { HttpError } from "../auth/http-error.js";
import {
  createCrudValidators,
  ensureObject,
  ensureRequiredString,
} from "../lib/crud-validation.js";
import { parseCreatedAtCursor } from "../lib/listing.js";
import type {
  EventStatusListCursor,
  EventStatusPayload,
  ListEventStatusesInput,
  UpdateEventStatusInput,
} from "./event-status.service.js";

const parseRequiredDateTime = (value: unknown, fieldName: string): Date => {
  const stringValue = ensureRequiredString(value, fieldName);
  const parsed = new Date(stringValue);
  if (Number.isNaN(parsed.getTime())) {
    throw new HttpError(400, `${fieldName} must be a valid ISO-8601 datetime string.`);
  }
  return parsed;
};

const parseEventStatusPayload = (payload: Record<string, unknown>) => {
  return {
    name: ensureRequiredString(payload.name, "name"),
  };
};

const parseEventStatusListCursor = (value: string): EventStatusListCursor => {
  return parseCreatedAtCursor(value);
};

const eventStatusValidators = createCrudValidators<EventStatusPayload, EventStatusListCursor>({
  idFieldName: "eventStatusId",
  parseCursor: parseEventStatusListCursor,
  parseCreateBody: parseEventStatusPayload,
});

export const parseEventStatusId = eventStatusValidators.parseId;
export const parseListEventStatusesInput: (value: unknown) => ListEventStatusesInput =
  eventStatusValidators.parseListInput;
export const parseCreateEventStatusInput = eventStatusValidators.parseCreateInput;
export const parseUpdateEventStatusInput = (value: unknown): UpdateEventStatusInput => {
  const payload = ensureObject(value, "body");
  return {
    ...parseEventStatusPayload(payload),
    expectedUpdatedAt: parseRequiredDateTime(payload.expectedUpdatedAt, "expectedUpdatedAt"),
  };
};
