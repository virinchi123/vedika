import type {
  EventStatusGetPayload,
  EventStatusSelect,
} from "../generated/prisma/models/EventStatus.js";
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

const eventStatusSelect = {
  id: true,
  name: true,
  createdAt: true,
  updatedAt: true,
} satisfies EventStatusSelect;

export type EventStatusPayload = {
  name: string;
};

export type UpdateEventStatusInput = EventStatusPayload & {
  expectedUpdatedAt: Date;
};

export type EventStatusListCursor = CreatedAtCursor;

export type EventStatusResponse = EventStatusGetPayload<{
  select: typeof eventStatusSelect;
}>;

export type ListEventStatusesInput = CursorPageParams<EventStatusListCursor>;
export type ListEventStatusesResponse = CursorListResult<EventStatusResponse>;

const eventStatusConflictMessages = {
  name: "An event status with that name already exists.",
} as const;

const eventStatusCrud = createCreatedAtCrudService<
  EventStatusPayload,
  typeof eventStatusSelect,
  EventStatusResponse
>({
  delegate: prisma.eventStatus,
  select: eventStatusSelect,
  notFoundMessage: "Event status not found.",
  uniqueConstraintMessages: eventStatusConflictMessages,
  deleteConflictMessage: "Cannot delete event status while event bookings reference it.",
});

export const createEventStatus = eventStatusCrud.create;
export const listEventStatuses: (input: ListEventStatusesInput) => Promise<ListEventStatusesResponse> =
  eventStatusCrud.list;
export const updateEventStatus = async (
  id: string,
  data: UpdateEventStatusInput,
): Promise<EventStatusResponse> => {
  const updatedAt = new Date(
    Math.max(Date.now(), data.expectedUpdatedAt.getTime() + 1),
  );

  try {
    return await prisma.eventStatus.update({
      where: {
        id,
        updatedAt: data.expectedUpdatedAt,
      },
      data: {
        name: data.name,
        updatedAt,
      },
      select: eventStatusSelect,
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
      const exists = await prisma.eventStatus.findUnique({ where: { id }, select: { id: true } });
      if (exists === null) throw new HttpError(404, "Event status not found.");
      throw new HttpError(409, "Event status changed. Reload and retry.");
    }

    const conflictMessage = findUniqueConstraintMessage(error, eventStatusConflictMessages);
    if (conflictMessage !== null) throw new HttpError(409, conflictMessage);
    throw error;
  }
};
export const deleteEventStatus = eventStatusCrud.remove;
