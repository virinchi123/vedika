import { HttpError } from "../auth/http-error.js";
import { ensureBoolean, ensureObject, parseId, parseOptionalId } from "../lib/crud-validation.js";
import { parseDisplayName } from "../lib/display-name.js";
import type { EventTypeChanges, EventTypePayload } from "./event-type.service.js";

export const parseEventTypeId = (value: unknown): string => parseId(value, "eventTypeId");

export const parseEventTypeInput = (value: unknown): EventTypePayload => {
  const body = ensureObject(value, "body");
  const name = parseDisplayName(body.name, "Event type name");
  const eventBaseTypeId = parseOptionalId(body.eventBaseTypeId, "eventBaseTypeId");

  if (eventBaseTypeId === null) {
    throw new HttpError(400, "eventBaseTypeId is required.");
  }

  return { name, eventBaseTypeId };
};

const parseList = (value: unknown, fieldName: string): unknown[] => {
  if (!Array.isArray(value)) {
    throw new HttpError(400, `${fieldName} must be an array.`);
  }

  return value;
};

const parseUpdate = (value: unknown, index: number): EventTypeChanges["update"][number] => {
  const { id, enabled } = ensureObject(value, `update[${index}]`);

  return { id: parseEventTypeId(id), enabled: ensureBoolean(enabled, "enabled") };
};

const assertNoRepeats = (ids: string[]): void => {
  if (new Set(ids).size < ids.length) {
    throw new HttpError(400, "Each event type can be changed only once.");
  }
};

export const parseEventTypeChanges = (value: unknown): EventTypeChanges => {
  const { order: listedIds = [], update: updates = [] } = ensureObject(value, "body");
  const order = parseList(listedIds, "order").map((id, index) => parseId(id, `order[${index}]`));
  const update = parseList(updates, "update").map(parseUpdate);

  if (order.length + update.length === 0) {
    throw new HttpError(400, "At least one change must be provided.");
  }

  assertNoRepeats(order);
  assertNoRepeats(update.map(({ id }) => id));

  return { order, update };
};
