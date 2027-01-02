import type {
  FollowupGetPayload,
  FollowupSelect,
} from "../generated/prisma/models/Followup.js";
import { Prisma } from "../generated/prisma/client.js";
import type { FollowupType } from "../generated/prisma/enums.js";
import { HttpError } from "../auth/http-error.js";
import { lockEventBooking, touchEventBooking } from "../event-booking/event-booking-lock.js";
import { updateLockedEventBooking } from "../event-booking/event-booking-update.js";
import { getEventBookingById, type EventBookingDetailResponse } from "../event-booking/event-booking.service.js";
import {
  buildCursorPage,
  createdAtPaging,
  type CreatedAtCursor,
  type CursorListResult,
  type CursorPageParams,
} from "../lib/listing.js";
import { isForeignKeyError } from "../lib/prisma-errors.js";
import { prisma } from "../lib/prisma.js";
import { ensureNextFollowup, eventFollowups, getNextFollowupNumber, markFollowupDone } from "./next-followup.js";

const followupSelect = {
  id: true,
  createdAt: true,
  updatedAt: true,
  dueDate: true,
  type: true,
  description: true,
  eventBookingId: true,
  serviceProviderId: true,
  customerInteractionId: true,
  number: true,
  completedAt: true,
} satisfies FollowupSelect;

type FollowupRecord = FollowupGetPayload<{
  select: typeof followupSelect;
}>;

const listedFollowupSelect = {
  ...followupSelect,
  eventBooking: {
    select: { id: true, customerName: true, bookingStart: true, phoneNumber1: true, eventStatusId: true },
  },
} satisfies FollowupSelect;

type ListedFollowupRecord = FollowupGetPayload<{
  select: typeof listedFollowupSelect;
}>;

export type FollowupPayload = {
  dueDate: Date;
  type: FollowupType;
  description: string | null;
  eventBookingId: string | null;
  serviceProviderId: string | null;
  customerInteractionId: string | null;
};

export type FollowupResponse = FollowupRecord;
export type ListedFollowupResponse = ListedFollowupRecord & {
  // When the event was last followed up. Null if it never was, and without an event.
  lastCompletedAt: Date | null;
};
export type FollowupListCursor = CreatedAtCursor;
export type ListFollowupsInput = CursorPageParams<FollowupListCursor> & {
  dueDate: Date | null;
  type: FollowupType | null;
  eventBookingId: string | null;
  serviceProviderId: string | null;
  includeDone: boolean;
};
export type ListFollowupsResponse = CursorListResult<ListedFollowupResponse>;

const followupNotFoundError = () => new HttpError(404, "Followup not found.");
const serviceProviderNotFoundError = () => new HttpError(404, "Service provider not found.");
const customerInteractionNotFoundError = () =>
  new HttpError(404, "Customer interaction not found.");

const assertServiceProviderExists = async (tx: Prisma.TransactionClient, id: string | null): Promise<void> => {
  if (id === null) {
    return;
  }

  const serviceProvider = await tx.serviceProvider.findUnique({
    where: {
      id,
    },
    select: {
      id: true,
    },
  });

  if (serviceProvider === null) {
    throw serviceProviderNotFoundError();
  }
};

const assertCustomerInteractionExists = async (tx: Prisma.TransactionClient, id: string | null): Promise<void> => {
  if (id === null) {
    return;
  }

  const customerInteraction = await tx.customerInteraction.findUnique({
    where: {
      id,
    },
    select: {
      id: true,
    },
  });

  if (customerInteraction === null) {
    throw customerInteractionNotFoundError();
  }
};

export const createFollowup = async (data: FollowupPayload): Promise<FollowupResponse> => {
  const { eventBookingId } = data;

  try {
    return await prisma.$transaction(async (tx) => {
      if (eventBookingId !== null) {
        await lockEventBooking(tx, eventBookingId);
      }

      await assertServiceProviderExists(tx, data.serviceProviderId);
      await assertCustomerInteractionExists(tx, data.customerInteractionId);

      if (eventBookingId === null) {
        return tx.followup.create({ data, select: followupSelect });
      }

      const number = await getNextFollowupNumber(tx, eventBookingId);
      const followup = await tx.followup.create({ data: { ...data, number }, select: followupSelect });
      await touchEventBooking(tx, eventBookingId);

      return followup;
    });
  } catch (error) {
    // The event is locked, so it can't have disappeared.
    if (isForeignKeyError(error)) {
      throw data.serviceProviderId === null ? customerInteractionNotFoundError() : serviceProviderNotFoundError();
    }

    throw error;
  }
};

export const getFollowupById = async (id: string): Promise<FollowupResponse> => {
  const followup = await prisma.followup.findUnique({
    where: {
      id,
    },
    select: followupSelect,
  });

  if (followup === null) {
    throw followupNotFoundError();
  }

  return followup;
};

/** Gives each follow-up of an event the time at which that event was last followed up, with one query for all of them. */
const addLastCompletedAt = async (followups: ListedFollowupRecord[]): Promise<ListedFollowupResponse[]> => {
  const eventBookingIds = new Set(followups.flatMap(({ eventBookingId }) => eventBookingId ?? []));
  const lastFollowups =
    eventBookingIds.size === 0
      ? []
      : await prisma.followup.groupBy({
          by: ["eventBookingId"],
          where: { ...eventFollowups, eventBookingId: { in: [...eventBookingIds] } },
          _max: { completedAt: true },
        });
  const lastCompletedAt = new Map(lastFollowups.map(({ eventBookingId, _max }) => [eventBookingId, _max.completedAt]));

  return followups.map((followup) => ({
    ...followup,
    lastCompletedAt: lastCompletedAt.get(followup.eventBookingId) ?? null,
  }));
};

export const listFollowups = async ({
  limit,
  cursor,
  dueDate,
  type,
  eventBookingId,
  serviceProviderId,
  includeDone,
}: ListFollowupsInput): Promise<ListFollowupsResponse> => {
  const whereConditions: Prisma.FollowupWhereInput[] = [];
  const cursorWhere = createdAtPaging.buildCursorWhere(cursor);

  if (cursorWhere !== undefined) {
    whereConditions.push(cursorWhere);
  }

  if (dueDate !== null) {
    whereConditions.push({
      dueDate,
    });
  }

  if (type !== null) {
    whereConditions.push({
      type,
    });
  }

  if (eventBookingId !== null) {
    whereConditions.push({
      eventBookingId,
    });
  }

  if (serviceProviderId !== null) {
    whereConditions.push({
      serviceProviderId,
    });
  }

  if (!includeDone) {
    whereConditions.push({
      completedAt: null,
    });
  }

  const followups = await prisma.followup.findMany({
    where:
      whereConditions.length === 0
        ? undefined
        : whereConditions.length === 1
          ? whereConditions[0]
          : {
              AND: whereConditions,
            },
    orderBy: createdAtPaging.orderBy,
    take: limit + 1,
    select: listedFollowupSelect,
  });
  const page = buildCursorPage({
    items: followups,
    limit,
    getCursor: createdAtPaging.getCursor,
  });

  return { ...page, items: await addLastCompletedAt(page.items) };
};

/** Marks a follow-up of an event done, changes the event's status when one is given, and creates the next follow-up. */
export const completeFollowup = async (
  id: string,
  eventStatusId: string | undefined,
): Promise<EventBookingDetailResponse> => {
  const { eventBookingId } = await getFollowupById(id);

  if (eventBookingId === null) {
    throw new HttpError(400, "Only a follow-up of an event can be marked done.");
  }

  return prisma.$transaction(async (tx) => {
    const current = await lockEventBooking(tx, eventBookingId);
    // Read after the event was locked, because someone else may have deleted it or marked it done until then.
    const followup = await tx.followup.findUnique({ where: { id }, select: { completedAt: true } });

    if (followup === null) {
      throw followupNotFoundError();
    }

    const nextStatusId = eventStatusId ?? current.eventStatusId;

    if (followup.completedAt === null) {
      await updateLockedEventBooking(tx, eventBookingId, current, { details: { eventStatusId: nextStatusId } });
      await markFollowupDone(tx, eventBookingId, id);
      await ensureNextFollowup(tx, eventBookingId);
    } else if (nextStatusId !== current.eventStatusId) {
      throw new HttpError(409, "Someone else has already followed up on this event.");
    }

    return getEventBookingById(eventBookingId, tx);
  });
};

export const deleteFollowup = async (id: string): Promise<void> => {
  const { eventBookingId } = await getFollowupById(id);

  await prisma.$transaction(async (tx) => {
    if (eventBookingId !== null) {
      await lockEventBooking(tx, eventBookingId);
    }

    // Someone else may have deleted it since it was read. One that is done stays in the history: an older app that still
    // shows it takes the 404 for "already deleted".
    const { count } = await tx.followup.deleteMany({ where: { id, completedAt: null } });

    if (count === 0) {
      throw followupNotFoundError();
    }

    if (eventBookingId !== null) {
      await touchEventBooking(tx, eventBookingId);
    }
  });
};
