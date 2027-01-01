import { HttpError } from "../auth/http-error.js";
import type { EventTypeColor } from "../generated/prisma/enums.js";
import {
  assertNoRepeats,
  ensureBoolean,
  ensureObject,
  parseId,
  parseIfSent,
  parseList,
  parseOptionalId,
} from "../lib/crud-validation.js";
import { parseDisplayName } from "../lib/display-name.js";
import { eventTypeColors } from "./event-type.colors.js";
import type { EventTypeChanges, EventTypePayload } from "./event-type.service.js";

export const parseEventTypeId = (value: unknown): string => parseId(value, "eventTypeId");

const parseColor = (value: unknown): EventTypeColor => {
  const color = eventTypeColors.find((option) => option === value);

  if (color === undefined) {
    throw new HttpError(400, `color must be one of ${eventTypeColors.join(", ")}.`);
  }

  return color;
};

export const parseEventTypeInput = (value: unknown): EventTypePayload => {
  const body = ensureObject(value, "body");
  const name = parseDisplayName(body.name, "Event type name");
  const eventBaseTypeId = parseOptionalId(body.eventBaseTypeId, "eventBaseTypeId");

  if (eventBaseTypeId === null) {
    throw new HttpError(400, "eventBaseTypeId is required.");
  }

  return { name, eventBaseTypeId, color: parseIfSent(body, "color", parseColor) };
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
