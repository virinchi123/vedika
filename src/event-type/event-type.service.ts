import { HttpError } from "../auth/http-error.js";
import {
  eventBaseTypeSelect,
  serializeEventBaseType,
  type EventBaseTypeResponse,
} from "../event-base-type/event-base-type.service.js";
import type { Prisma } from "../generated/prisma/client.js";
import type { EventTypeColor } from "../generated/prisma/enums.js";
import type { EventTypeGetPayload, EventTypeSelect } from "../generated/prisma/models/EventType.js";
import { findUniqueConstraintMessage } from "../lib/prisma-errors.js";
import { prisma } from "../lib/prisma.js";
import { assertColorAllowed, fillColors, nextColor } from "./event-type.colors.js";

const eventTypeSelect = {
  id: true,
  name: true,
  enabled: true,
  color: true,
  createdAt: true,
  updatedAt: true,
  eventBaseType: { select: eventBaseTypeSelect },
} satisfies EventTypeSelect;

type EventTypeRecord = EventTypeGetPayload<{
  select: typeof eventTypeSelect;
}>;

export type EventTypeResponse = Omit<EventTypeRecord, "color" | "eventBaseType"> & {
  color: EventTypeColor;
  position: number;
  eventBaseType: EventBaseTypeResponse;
};

export type EventTypePayload = {
  name: string;
  eventBaseTypeId: string;
  color: EventTypeColor | undefined; // Undefined when it is left out.
};

// A field that is left out keeps its value.
export type EventTypeUpdate = Partial<EventTypePayload>;

type SaveOptions = { mayChooseColor: boolean };

export type EventTypeChanges = {
  order: string[]; // The ids that come first, in their new order.
  update: { id: string; enabled: boolean }[];
};

// The previous backend version adds event types without a position or a colour. The place in the list has no gaps or
// repeats, and every type has a colour, whatever is stored.
const readEventTypes = async (client: Prisma.TransactionClient): Promise<EventTypeResponse[]> => {
  const eventTypes = await client.eventType.findMany({
    orderBy: [{ position: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }, { id: "asc" }],
    select: eventTypeSelect,
  });

  return fillColors(eventTypes).map((eventType, index) => ({
    ...eventType,
    position: index + 1,
    eventBaseType: serializeEventBaseType(eventType.eventBaseType),
  }));
};

const getIds = (eventTypes: EventTypeResponse[]): string[] => eventTypes.map(({ id }) => id);

// Gives each type without a stored colour the one that it is shown with, so that no later change moves it.
const storeMissingColors = async (
  transactionClient: Prisma.TransactionClient,
  eventTypes: EventTypeResponse[],
): Promise<void> => {
  const colors = eventTypes.map(({ color }) => color);

  await transactionClient.$executeRaw`
    UPDATE "EventType" AS "eventType"
    SET "color" = listed."color"::"EventTypeColor", "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
    FROM unnest(${getIds(eventTypes)}::text[], ${colors}::text[]) AS listed("id", "color")
    WHERE listed."id" = "eventType"."id" AND "eventType"."color" IS NULL
  `;
};

// Any fixed number works, as long as nothing else in this database locks the same one.
const eventTypeChangesLockKey = 1_920_003;

// Makes changes run one at a time, and returns the event types as they are then, with their colours stored. All rows
// are locked at once, in the order of their ids. Locking them one by one as they are written could end in a deadlock.
const lockEventTypes = async (transactionClient: Prisma.TransactionClient): Promise<EventTypeResponse[]> => {
  // $queryRaw can't read this function's void result.
  await transactionClient.$executeRaw`SELECT pg_advisory_xact_lock(${eventTypeChangesLockKey}::bigint)`;
  await transactionClient.$queryRaw`SELECT "id" FROM "EventType" ORDER BY "id" FOR NO KEY UPDATE`;

  const eventTypes = await readEventTypes(transactionClient);
  await storeMissingColors(transactionClient, eventTypes);

  return eventTypes;
};

// Nobody can disable this base type until the transaction ends.
const lockEventBaseType = async (
  transactionClient: Prisma.TransactionClient,
  id: string,
): Promise<{ id: string; enabled: boolean }> => {
  const [baseType] = await transactionClient.$queryRaw<Array<{ id: string; enabled: boolean }>>`
    SELECT "id", "enabled" FROM "EventBaseType" WHERE "id" = ${id} FOR SHARE
  `;

  if (baseType === undefined) {
    throw new HttpError(404, "Event base type not found.");
  }

  return baseType;
};

const baseTypeDisabledError = (statusCode: 400 | 409) =>
  new HttpError(statusCode, "This event base type is disabled. Choose another.");

// The unique index is on lower(name). Prisma's adapter cuts that at its first closing bracket.
const eventTypeConflictMessages = {
  "lower(name": "An Event Type with this name already exists. Please enter a different name.",
} as const;

const writeName = async <TResult>(write: () => Promise<TResult>): Promise<TResult> => {
  try {
    return await write();
  } catch (error) {
    const conflictMessage = findUniqueConstraintMessage(error, eventTypeConflictMessages);

    throw conflictMessage === null ? error : new HttpError(409, conflictMessage);
  }
};

// Stores the places 1 to n, and leaves the rows that already have theirs unchanged.
const storeOrder = async (transactionClient: Prisma.TransactionClient, ids: string[]): Promise<void> => {
  await transactionClient.$executeRaw`
    UPDATE "EventType" AS "eventType"
    SET "position" = listed."place", "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
    FROM unnest(${ids}::text[]) WITH ORDINALITY AS listed("id", "place")
    WHERE listed."id" = "eventType"."id" AND "eventType"."position" IS DISTINCT FROM listed."place"
  `;
};

const findEventType = (eventTypes: EventTypeResponse[], id: string): EventTypeResponse => {
  const eventType = eventTypes.find((candidate) => candidate.id === id);

  if (eventType === undefined) {
    throw new HttpError(404, "Event type not found.");
  }

  return eventType;
};

export const listEventTypes = (): Promise<EventTypeResponse[]> => readEventTypes(prisma);

export const createEventType = (
  data: EventTypePayload,
  { mayChooseColor }: SaveOptions,
): Promise<EventTypeResponse> =>
  prisma.$transaction(async (transactionClient) => {
    assertColorAllowed(null, data.color, mayChooseColor);
    const current = await lockEventTypes(transactionClient);

    if (!(await lockEventBaseType(transactionClient, data.eventBaseTypeId)).enabled) {
      throw baseTypeDisabledError(400);
    }

    const { id } = await writeName(() =>
      transactionClient.eventType.create({
        data: {
          ...data,
          color: data.color ?? nextColor(current.map(({ color }) => color)),
          position: current.length + 1,
        },
        select: { id: true },
      }),
    );
    await storeOrder(transactionClient, getIds(current));

    return findEventType(await readEventTypes(transactionClient), id);
  });

export const updateEventType = (
  id: string,
  data: EventTypeUpdate,
  { mayChooseColor }: SaveOptions,
): Promise<EventTypeResponse> =>
  prisma.$transaction(async (transactionClient) => {
    const current = await lockEventTypes(transactionClient);
    const { eventBaseType, color } = findEventType(current, id);
    assertColorAllowed(color, data.color, mayChooseColor);
    const nextBaseType = await lockEventBaseType(transactionClient, data.eventBaseTypeId ?? eventBaseType.id);

    if (!nextBaseType.enabled && nextBaseType.id !== eventBaseType.id) {
      throw baseTypeDisabledError(409);
    }

    await writeName(() => transactionClient.eventType.update({ where: { id }, data }));
    await storeOrder(transactionClient, getIds(current));

    return findEventType(await readEventTypes(transactionClient), id);
  });

export const saveEventTypeChanges = ({ order, update }: EventTypeChanges): Promise<EventTypeResponse[]> =>
  prisma.$transaction(async (transactionClient) => {
    const currentIds = getIds(await lockEventTypes(transactionClient));
    const knownIds = new Set(currentIds);

    if ([...order, ...update.map(({ id }) => id)].some((id) => !knownIds.has(id))) {
      throw new HttpError(404, "Event type not found.");
    }

    for (const enabled of [true, false]) {
      const ids = update.filter((item) => item.enabled === enabled).map(({ id }) => id);

      await transactionClient.eventType.updateMany({ where: { id: { in: ids } }, data: { enabled } });
    }

    // A set keeps the first of each id, so the types missing from the order follow in their present order.
    await storeOrder(transactionClient, [...new Set([...order, ...currentIds])]);

    return readEventTypes(transactionClient);
  });
