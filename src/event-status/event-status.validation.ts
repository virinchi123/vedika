import { HttpError } from "../auth/http-error.js";
import { EventStatusType } from "../generated/prisma/enums.js";
import {
  assertChangeCount,
  assertNoRepeats,
  ensureBoolean,
  ensureObject,
  parseChanges,
  parseId,
} from "../lib/crud-validation.js";
import { parseDisplayName } from "../lib/display-name.js";
import { parseCreatedAtCursor, parseCursorPageParams } from "../lib/listing.js";
import type { EventStatusChanges, ListEventStatusesInput } from "./event-status.service.js";

const eventStatusTypes = Object.values(EventStatusType);

const parseName = (value: unknown): string => parseDisplayName(value, "Event status name");

const parseType = (value: unknown): EventStatusType => {
  const type = eventStatusTypes.find((option) => option === value);

  if (type === undefined) {
    throw new HttpError(400, `type must be one of ${eventStatusTypes.join(", ")}.`);
  }

  return type;
};

const parseAdd = (value: unknown, itemName: string): EventStatusChanges["add"][number] => {
  const { type, name, enabled } = ensureObject(value, itemName);

  return {
    type: parseType(type),
    name: parseName(name),
    ...(enabled === undefined ? {} : { enabled: ensureBoolean(enabled, "enabled") }),
  };
};

const parseUpdate = (value: unknown, itemName: string): EventStatusChanges["update"][number] => {
  const { id, type, name, enabled } = ensureObject(value, itemName);

  if (type !== undefined) {
    throw new HttpError(400, "An event status can't change its type.");
  }

  if (name === undefined && enabled === undefined) {
    throw new HttpError(400, "At least one of name or enabled must be provided.");
  }

  return {
    id: parseId(id, "eventStatusId"),
    ...(name === undefined ? {} : { name: parseName(name) }),
    ...(enabled === undefined ? {} : { enabled: ensureBoolean(enabled, "enabled") }),
  };
};

export const parseListEventStatusesInput = (value: unknown): ListEventStatusesInput =>
  parseCursorPageParams(value, { parseCursor: parseCreatedAtCursor });

export const parseEventStatusChanges = (value: unknown): EventStatusChanges => {
  const body = ensureObject(value, "body");
  const add = parseChanges(body.add, "add", parseAdd);
  const update = parseChanges(body.update, "update", parseUpdate);

  if (add.length + update.length === 0) {
    throw new HttpError(400, "At least one change must be provided.");
  }

  assertChangeCount(add.length + update.length);
  assertNoRepeats(update.map(({ id }) => id), "event status");

  return { add, update };
};
