import { HttpError } from "../auth/http-error.js";
import {
  assertNoRepeats,
  ensureBoolean,
  ensureObject,
  parseId,
  parseList,
  parseOptionalId,
} from "../lib/crud-validation.js";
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

const parseUpdate = (value: unknown, itemName: string): EventTypeChanges["update"][number] => {
  const { id, enabled } = ensureObject(value, itemName);

  return { id: parseEventTypeId(id), enabled: ensureBoolean(enabled, "enabled") };
};

export const parseEventTypeChanges = (value: unknown): EventTypeChanges => {
  const body = ensureObject(value, "body");
  const order = parseList(body.order, "order", parseId);
  const update = parseList(body.update, "update", parseUpdate);

  if (order.length + update.length === 0) {
    throw new HttpError(400, "At least one change must be provided.");
  }

  assertNoRepeats(order, "event type");
  assertNoRepeats(update.map(({ id }) => id), "event type");

  return { order, update };
};
