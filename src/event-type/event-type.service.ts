import type {
  EventTypeGetPayload,
  EventTypeSelect,
} from "../generated/prisma/models/EventType.js";
import { Prisma } from "../generated/prisma/client.js";
import { HttpError } from "../auth/http-error.js";
import {
  type CreatedAtCursor,
  type CursorListResult,
  type CursorPageParams,
} from "../lib/listing.js";
import { createCreatedAtCrudService } from "../lib/crud-service.js";
import { findUniqueConstraintMessage } from "../lib/prisma-errors.js";
import { prisma } from "../lib/prisma.js";

const eventTypeSelect = {
  id: true,
  name: true,
  createdAt: true,
  updatedAt: true,
} satisfies EventTypeSelect;

export type EventTypePayload = {
  name: string;
};

export type UpdateEventTypeInput = EventTypePayload & {
  expectedUpdatedAt: Date;
};

export type EventTypeListCursor = CreatedAtCursor;

export type EventTypeResponse = EventTypeGetPayload<{
  select: typeof eventTypeSelect;
}>;

export type ListEventTypesInput = CursorPageParams<EventTypeListCursor>;
export type ListEventTypesResponse = CursorListResult<EventTypeResponse>;

const eventTypeConflictMessages = {
  name: "An event type with that name already exists.",
} as const;

const eventTypeCrud = createCreatedAtCrudService<EventTypePayload, typeof eventTypeSelect, EventTypeResponse>({
  delegate: prisma.eventType,
  select: eventTypeSelect,
  notFoundMessage: "Event type not found.",
  uniqueConstraintMessages: eventTypeConflictMessages,
  deleteConflictMessage: "Cannot delete event type while event bookings reference it.",
});

export const createEventType = async (data: EventTypePayload): Promise<EventTypeResponse> => {
  try {
    return await prisma.eventType.create({
      data: {
        ...data,
        defaultBookingConfiguration: {
          create: {},
        },
      },
      select: eventTypeSelect,
    });
  } catch (error) {
    const conflictMessage = findUniqueConstraintMessage(error, eventTypeConflictMessages);

    if (conflictMessage !== null) {
      throw new HttpError(409, conflictMessage);
    }

    throw error;
  }
};
export const listEventTypes: (input: ListEventTypesInput) => Promise<ListEventTypesResponse> =
  eventTypeCrud.list;
export const updateEventType = async (
  id: string,
  data: UpdateEventTypeInput,
): Promise<EventTypeResponse> => {
  const updatedAt = new Date(
    Math.max(Date.now(), data.expectedUpdatedAt.getTime() + 1),
  );

  try {
    return await prisma.eventType.update({
      where: {
        id,
        updatedAt: data.expectedUpdatedAt,
      },
      data: {
        name: data.name,
        updatedAt,
      },
      select: eventTypeSelect,
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
      const exists = await prisma.eventType.findUnique({ where: { id }, select: { id: true } });
      if (exists === null) throw new HttpError(404, "Event type not found.");
      throw new HttpError(409, "Event type changed. Reload and retry.");
    }

    const conflictMessage = findUniqueConstraintMessage(error, eventTypeConflictMessages);
    if (conflictMessage !== null) throw new HttpError(409, conflictMessage);
    throw error;
  }
};
export const deleteEventType = eventTypeCrud.remove;
