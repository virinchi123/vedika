import { HttpError } from "../auth/http-error.js";
import { ensureBoolean, ensureObject, parseId } from "../lib/crud-validation.js";
import { parseDisplayName } from "../lib/display-name.js";
import { parseTimeOfDay } from "../lib/time-of-day.js";
import type { EventBaseTypePayload, EventBaseTypeUpdate } from "./event-base-type.service.js";

const maxChanges = 100;
const maxDurationInMinutes = 59_940; // 999 hours

const parseStartTime = (value: unknown): Date => parseTimeOfDay(value, "defaultStartTime");

const parseDuration = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > maxDurationInMinutes) {
    throw new HttpError(400, `defaultDurationInMinutes must be a whole number from 1 to ${maxDurationInMinutes}.`);
  }

  return value;
};

export const parseCreateEventBaseTypeInput = (value: unknown): EventBaseTypePayload => {
  const { name, defaultStartTime, defaultDurationInMinutes } = ensureObject(value, "body");

  return {
    name: parseDisplayName(name, "Event base type name"),
    defaultStartTime: parseStartTime(defaultStartTime),
    defaultDurationInMinutes: parseDuration(defaultDurationInMinutes),
  };
};

const parseUpdate = (value: unknown, index: number): EventBaseTypeUpdate => {
  const { id, name, defaultStartTime, defaultDurationInMinutes, enabled } = ensureObject(value, `update[${index}]`);

  if (name !== undefined) {
    throw new HttpError(400, "An event base type can't be renamed.");
  }

  if (defaultStartTime === undefined && defaultDurationInMinutes === undefined && enabled === undefined) {
    throw new HttpError(
      400,
      "At least one of defaultStartTime, defaultDurationInMinutes or enabled must be provided.",
    );
  }

  return {
    id: parseId(id, "eventBaseTypeId"),
    ...(defaultStartTime === undefined ? {} : { defaultStartTime: parseStartTime(defaultStartTime) }),
    ...(defaultDurationInMinutes === undefined
      ? {}
      : { defaultDurationInMinutes: parseDuration(defaultDurationInMinutes) }),
    ...(enabled === undefined ? {} : { enabled: ensureBoolean(enabled, "enabled") }),
  };
};

export const parseEventBaseTypeChanges = (value: unknown): EventBaseTypeUpdate[] => {
  const { update = [] } = ensureObject(value, "body");

  if (!Array.isArray(update)) {
    throw new HttpError(400, "update must be an array.");
  }

  if (update.length === 0) {
    throw new HttpError(400, "At least one change must be provided.");
  }

  if (update.length > maxChanges) {
    throw new HttpError(400, `At most ${maxChanges} changes can be saved at once.`);
  }

  const changes = update.map(parseUpdate);

  if (new Set(changes.map(({ id }) => id)).size < changes.length) {
    throw new HttpError(400, "Each event base type can be changed only once.");
  }

  return changes;
};
