import { HttpError } from "../auth/http-error.js";
import { EventStatusType } from "../generated/prisma/enums.js";
import { ensureBoolean, ensureObject, parseId } from "../lib/crud-validation.js";
import { parseDisplayName } from "../lib/display-name.js";
import { parseCreatedAtCursor, parseCursorPageParams } from "../lib/listing.js";
import type { EventStatusChanges, ListEventStatusesInput } from "./event-status.service.js";

const maxChanges = 100;
const eventStatusTypes = Object.values(EventStatusType);

const parseName = (value: unknown): string => parseDisplayName(value, "Event status name");

const parseType = (value: unknown): EventStatusType => {
  const type = eventStatusTypes.find((option) => option === value);

  if (type === undefined) {
    throw new HttpError(400, `type must be one of ${eventStatusTypes.join(", ")}.`);
  }

  return type;
};

// A list that is left out has no changes.
const parseList = (value: unknown, fieldName: string): unknown[] => {
  if (value === undefined) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw new HttpError(400, `${fieldName} must be an array.`);
  }

  return value;
};

const parseAdd = (value: unknown, index: number): EventStatusChanges["add"][number] => {
  const { type, name, enabled } = ensureObject(value, `add[${index}]`);

  return {
    type: parseType(type),
    name: parseName(name),
    ...(enabled === undefined ? {} : { enabled: ensureBoolean(enabled, "enabled") }),
  };
};

const parseUpdate = (value: unknown, index: number): EventStatusChanges["update"][number] => {
  const { id, type, name, enabled } = ensureObject(value, `update[${index}]`);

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
  const add = parseList(body.add, "add");
  const update = parseList(body.update, "update");
  const changeCount = add.length + update.length;

  if (changeCount === 0) {
    throw new HttpError(400, "At least one change must be provided.");
  }

  if (changeCount > maxChanges) {
    throw new HttpError(400, `At most ${maxChanges} changes can be saved at once.`);
  }

  const changes = { add: add.map(parseAdd), update: update.map(parseUpdate) };

  if (new Set(changes.update.map(({ id }) => id)).size < update.length) {
    throw new HttpError(400, "Each event status can be changed only once.");
  }

  return changes;
};
