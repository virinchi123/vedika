import { HttpError } from "../auth/http-error.js";
import type { EventStatusType, Prisma } from "../generated/prisma/client.js";
import type {
  EventStatusGetPayload,
  EventStatusSelect,
} from "../generated/prisma/models/EventStatus.js";
import {
  buildCreatedAtDescCursorOrderBy,
  buildCreatedAtDescCursorWhere,
  buildCursorPage,
  getCreatedAtCursor,
  type CreatedAtCursor,
  type CursorListResult,
  type CursorPageParams,
} from "../lib/listing.js";
import { findUniqueConstraintMessage } from "../lib/prisma-errors.js";
import { prisma } from "../lib/prisma.js";
import { nextStatusTypes } from "./event-status-transitions.js";
import { eventStatusTypeLabels } from "./event-status-types.js";

const eventStatusSelect = {
  id: true,
  name: true,
  type: true,
  enabled: true,
  createdAt: true,
  updatedAt: true,
} satisfies EventStatusSelect;

type EventStatusRecord = EventStatusGetPayload<{
  select: typeof eventStatusSelect;
}>;

export type EventStatusResponse = EventStatusRecord & { nextTypes: readonly EventStatusType[] };

export type ListEventStatusesInput = CursorPageParams<CreatedAtCursor>;
export type ListEventStatusesResponse = CursorListResult<EventStatusResponse>;

export type EventStatusChanges = {
  add: { type: EventStatusType; name: string; enabled?: boolean }[]; // enabled defaults to true
  update: { id: string; name?: string; enabled?: boolean }[];
};

type TypeAndName = Pick<EventStatusRecord, "type" | "name">;

const serializeEventStatus = (status: EventStatusRecord): EventStatusResponse => ({
  ...status,
  nextTypes: nextStatusTypes[status.type],
});

export const listEventStatuses = async ({
  limit,
  cursor,
}: ListEventStatusesInput): Promise<ListEventStatusesResponse> => {
  const items = await prisma.eventStatus.findMany({
    where: buildCreatedAtDescCursorWhere(cursor),
    orderBy: buildCreatedAtDescCursorOrderBy(),
    take: limit + 1,
    select: eventStatusSelect,
  });

  return buildCursorPage({ items: items.map(serializeEventStatus), limit, getCursor: getCreatedAtCursor });
};

// Any fixed number works, as long as nothing else in this database locks the same one.
const eventStatusChangesLockKey = 1_920_002;

// Makes saves run one at a time. All rows are locked at once, in the order of their ids, because an event that changes
// status locks two of them in that order. Locking them one by one as they are written could end in a deadlock.
const lockEventStatuses = async (transactionClient: Prisma.TransactionClient): Promise<void> => {
  // $queryRaw can't read this function's void result.
  await transactionClient.$executeRaw`SELECT pg_advisory_xact_lock(${eventStatusChangesLockKey}::bigint)`;
  await transactionClient.$queryRaw`SELECT "id" FROM "EventStatus" ORDER BY "id" FOR NO KEY UPDATE`;
};

// PostgreSQL sorts types in the order in which the schema declares them, which is their display order.
const readEventStatuses = (transactionClient: Prisma.TransactionClient): Promise<EventStatusRecord[]> =>
  transactionClient.eventStatus.findMany({
    orderBy: [{ type: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    select: eventStatusSelect,
  });

const nameTakenMessage = ({ type, name }: TypeAndName): string =>
  `"${name}" already exists under ${eventStatusTypeLabels[type]}.`;

const assertNamesAreFree = (kept: TypeAndName[], changed: TypeAndName[]): void => {
  const getKey = ({ type, name }: TypeAndName) => `${type} ${name.toLowerCase()}`;
  const statusByKey = new Map(kept.map((status) => [getKey(status), status]));

  for (const status of changed) {
    const existing = statusByKey.get(getKey(status));

    if (existing !== undefined) {
      throw new HttpError(409, nameTakenMessage(existing));
    }

    statusByKey.set(getKey(status), status);
  }
};

// The database has the last word on names: the previous backend version adds statuses without taking the lock, and
// PostgreSQL can lower-case a letter differently.
const writeName = async (status: TypeAndName, write: () => Promise<unknown>): Promise<void> => {
  try {
    await write();
  } catch (error) {
    // The unique index is on (type, lower(name)). Prisma's adapter cuts that at its first closing bracket,
    // and conflict keys are sorted.
    const message = findUniqueConstraintMessage(error, { "lower(name,type": nameTakenMessage(status) });

    throw message === null ? error : new HttpError(409, message);
  }
};

export const saveEventStatusChanges = (changes: EventStatusChanges): Promise<EventStatusResponse[]> =>
  prisma.$transaction(async (transactionClient) => {
    await lockEventStatuses(transactionClient);

    const current = await readEventStatuses(transactionClient);
    const currentById = new Map(current.map((status) => [status.id, status]));
    const updated = changes.update.map(({ id, name, enabled }) => {
      const status = currentById.get(id);

      if (status === undefined) {
        throw new HttpError(404, "Event status not found.");
      }

      return { ...status, name: name ?? status.name, enabled: enabled ?? status.enabled };
    });
    const added = changes.add.map(({ type, name, enabled = true }) => ({ type, name, enabled }));

    const renamed = updated.filter(({ id, name }) => name !== currentById.get(id)?.name);
    const renamedIds = new Set(renamed.map(({ id }) => id));
    assertNamesAreFree(
      current.filter(({ id }) => !renamedIds.has(id)),
      [...renamed, ...added],
    );

    const updatedIds = new Set(updated.map(({ id }) => id));
    const result = [...current.filter(({ id }) => !updatedIds.has(id)), ...updated, ...added];

    if (!result.some(({ type, enabled }) => type === "PURSUIT" && enabled)) {
      throw new HttpError(409, "Keep at least one Pursuit status enabled, so new events can be created.");
    }

    // Frees the old names first. Otherwise two statuses that swap names would break the unique index halfway.
    // No real name starts with a line break, so these can't be taken.
    await transactionClient.$executeRaw`
      UPDATE "EventStatus" SET "name" = chr(10) || "id" WHERE "id" = ANY(${[...renamedIds]})
    `;

    for (const { id, type, name, enabled } of updated) {
      await writeName({ type, name }, () =>
        transactionClient.eventStatus.update({ where: { id }, data: { name, enabled } }),
      );
    }

    // Statuses are sorted by age, so each one added is 1 ms newer than the one before it.
    const newestTime = Math.max(...current.map(({ createdAt }) => createdAt.getTime()));
    const firstTime = Math.max(Date.now(), newestTime + 1);

    for (const [index, status] of added.entries()) {
      await writeName(status, () =>
        transactionClient.eventStatus.create({ data: { ...status, createdAt: new Date(firstTime + index) } }),
      );
    }

    return (await readEventStatuses(transactionClient)).map(serializeEventStatus);
  });
