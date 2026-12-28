import type {
  EventStatusGetPayload,
  EventStatusSelect,
} from "../generated/prisma/models/EventStatus.js";
import {
  type CreatedAtCursor,
  type CursorListResult,
  type CursorPageParams,
} from "../lib/listing.js";
import { createCreatedAtCrudService } from "../lib/crud-service.js";
import { prisma } from "../lib/prisma.js";

const eventStatusSelect = {
  id: true,
  name: true,
  type: true,
  enabled: true,
  createdAt: true,
  updatedAt: true,
} satisfies EventStatusSelect;

export type EventStatusPayload = {
  name: string;
};

export type EventStatusListCursor = CreatedAtCursor;

export type EventStatusResponse = EventStatusGetPayload<{
  select: typeof eventStatusSelect;
}>;

export type ListEventStatusesInput = CursorPageParams<EventStatusListCursor>;
export type ListEventStatusesResponse = CursorListResult<EventStatusResponse>;

// The unique index is on (type, lower(name)). Prisma's adapter cuts that at its first closing bracket,
// and conflict keys are sorted.
const eventStatusConflictMessages = {
  "lower(name,type": "An event status with that name already exists.",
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
});

export const createEventStatus = eventStatusCrud.create;
export const listEventStatuses: (input: ListEventStatusesInput) => Promise<ListEventStatusesResponse> =
  eventStatusCrud.list;
export const updateEventStatus = eventStatusCrud.update;
export const deleteEventStatus = eventStatusCrud.remove;
