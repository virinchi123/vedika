import { HttpError } from "../auth/http-error.js";
import type { Prisma } from "../generated/prisma/client.js";
import type {
  EventBaseTypeGetPayload,
  EventBaseTypeSelect,
} from "../generated/prisma/models/EventBaseType.js";
import { findUniqueConstraintMessage } from "../lib/prisma-errors.js";
import { prisma } from "../lib/prisma.js";
import { formatTimeOfDay } from "../lib/time-of-day.js";

export const eventBaseTypeSelect = {
  id: true,
  name: true,
  enabled: true,
  defaultStartTime: true,
  defaultDurationInMinutes: true,
  createdAt: true,
  updatedAt: true,
} satisfies EventBaseTypeSelect;

type EventBaseTypeRecord = EventBaseTypeGetPayload<{
  select: typeof eventBaseTypeSelect;
}>;

export type EventBaseTypeResponse = Omit<EventBaseTypeRecord, "defaultStartTime"> & {
  defaultStartTime: string;
};

export type EventBaseTypePayload = {
  name: string;
  defaultStartTime: Date;
  defaultDurationInMinutes: number;
};

// A field that is left out keeps its value.
export type EventBaseTypeUpdate = {
  id: string;
  defaultStartTime?: Date;
  defaultDurationInMinutes?: number;
  enabled?: boolean;
};

// The unique index is on lower(name). Prisma's adapter cuts that at its first closing bracket.
const eventBaseTypeConflictMessages = {
  "lower(name": "An Event Base Type with this name already exists. Please enter a different name.",
} as const;

export const serializeEventBaseType = (baseType: EventBaseTypeRecord): EventBaseTypeResponse => ({
  ...baseType,
  defaultStartTime: formatTimeOfDay(baseType.defaultStartTime),
});

const readEventBaseTypes = async (client: Prisma.TransactionClient): Promise<EventBaseTypeResponse[]> => {
  const baseTypes = await client.eventBaseType.findMany({
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: eventBaseTypeSelect,
  });

  return baseTypes.map(serializeEventBaseType);
};

export const listEventBaseTypes = (): Promise<EventBaseTypeResponse[]> => readEventBaseTypes(prisma);

export const createEventBaseType = async (data: EventBaseTypePayload): Promise<EventBaseTypeResponse> => {
  try {
    return serializeEventBaseType(await prisma.eventBaseType.create({ data, select: eventBaseTypeSelect }));
  } catch (error) {
    const conflictMessage = findUniqueConstraintMessage(error, eventBaseTypeConflictMessages);

    throw conflictMessage === null ? error : new HttpError(409, conflictMessage);
  }
};

export const saveEventBaseTypeChanges = (updates: EventBaseTypeUpdate[]): Promise<EventBaseTypeResponse[]> =>
  prisma.$transaction(async (transactionClient) => {
    // Locks all rows at once, in the order of their ids. Locking them one by one as they are written could end in a
    // deadlock with another save.
    const locked = await transactionClient.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "EventBaseType" WHERE "id" = ANY(${updates.map(({ id }) => id)}) ORDER BY "id" FOR NO KEY UPDATE
    `;

    if (locked.length < updates.length) {
      throw new HttpError(404, "Event base type not found.");
    }

    for (const { id, ...data } of updates) {
      await transactionClient.eventBaseType.update({ where: { id }, data });
    }

    return readEventBaseTypes(transactionClient);
  });
