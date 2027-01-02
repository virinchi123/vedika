import { HttpError } from "../auth/http-error.js";
import { assertNoRepeats, ensureBoolean, ensureObject, parseChanges, parseId } from "../lib/crud-validation.js";
import { parseDisplayName } from "../lib/display-name.js";
import { parseTimeOfDay } from "../lib/time-of-day.js";
import type { EventBaseTypePayload, EventBaseTypeUpdate } from "./event-base-type.service.js";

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

const parseUpdate = (value: unknown, itemName: string): EventBaseTypeUpdate => {
  const { id, name, defaultStartTime, defaultDurationInMinutes, enabled } = ensureObject(value, itemName);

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
  const update = parseChanges(ensureObject(value, "body").update, "update", parseUpdate);

  if (update.length === 0) {
    throw new HttpError(400, "At least one change must be provided.");
  }

  assertNoRepeats(update.map(({ id }) => id), "event base type");

  return update;
};
