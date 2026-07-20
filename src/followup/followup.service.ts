import type {
  FollowupGetPayload,
  FollowupSelect,
} from "../generated/prisma/models/Followup.js";
import { Prisma } from "../generated/prisma/client.js";
import type { FollowupType } from "../generated/prisma/enums.js";
import { HttpError } from "../auth/http-error.js";
import {
  buildCreatedAtDescCursorOrderBy,
  buildCreatedAtDescCursorWhere,
  buildCursorPage,
  getCreatedAtCursor,
  type CreatedAtCursor,
  type CursorListResult,
  type CursorPageParams,
} from "../lib/listing.js";
import { prisma } from "../lib/prisma.js";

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
} satisfies FollowupSelect;

type FollowupRecord = FollowupGetPayload<{
  select: typeof followupSelect;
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
export type CompleteFollowupInput = {
  eventStatusId: string | null;
  expectedEventBookingUpdatedAt: Date | null;
  expectedEventStatusId: string | null;
};
export type FollowupListCursor = CreatedAtCursor;
export type ListFollowupsInput = CursorPageParams<FollowupListCursor> & {
  dueDate: Date | null;
  type: FollowupType | null;
  eventBookingId: string | null;
  serviceProviderId: string | null;
};
export type ListFollowupsResponse = CursorListResult<FollowupResponse>;

const followupNotFoundError = () => new HttpError(404, "Followup not found.");
const eventBookingNotFoundError = () => new HttpError(404, "Event booking not found.");
const eventStatusNotFoundError = () => new HttpError(404, "Event status not found.");
const serviceProviderNotFoundError = () => new HttpError(404, "Service provider not found.");
const customerInteractionNotFoundError = () =>
  new HttpError(404, "Customer interaction not found.");
const eventBookingChangedError = () =>
  new HttpError(409, "Event booking changed. Reload and retry.");

const isForeignKeyError = (error: unknown): boolean => {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003";
};

const assertEventBookingExists = async (id: string | null): Promise<void> => {
  if (id === null) {
    return;
  }

  const eventBooking = await prisma.eventBooking.findUnique({
    where: {
      id,
    },
    select: {
      id: true,
    },
  });

  if (eventBooking === null) {
    throw eventBookingNotFoundError();
  }
};

const assertServiceProviderExists = async (id: string | null): Promise<void> => {
  if (id === null) {
    return;
  }

  const serviceProvider = await prisma.serviceProvider.findUnique({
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

const assertCustomerInteractionExists = async (id: string | null): Promise<void> => {
  if (id === null) {
    return;
  }

  const customerInteraction = await prisma.customerInteraction.findUnique({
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

const findMissingFollowupReferenceError = async (
  data: FollowupPayload,
): Promise<HttpError | null> => {
  if (data.eventBookingId !== null) {
    const eventBooking = await prisma.eventBooking.findUnique({
      where: { id: data.eventBookingId },
      select: { id: true },
    });
    if (eventBooking === null) return eventBookingNotFoundError();
  }

  if (data.serviceProviderId !== null) {
    const serviceProvider = await prisma.serviceProvider.findUnique({
      where: { id: data.serviceProviderId },
      select: { id: true },
    });
    if (serviceProvider === null) return serviceProviderNotFoundError();
  }

  if (data.customerInteractionId !== null) {
    const customerInteraction = await prisma.customerInteraction.findUnique({
      where: { id: data.customerInteractionId },
      select: { id: true },
    });
    if (customerInteraction === null) return customerInteractionNotFoundError();
  }

  return null;
};

export const createFollowup = async (data: FollowupPayload): Promise<FollowupResponse> => {
  await assertEventBookingExists(data.eventBookingId);
  await assertServiceProviderExists(data.serviceProviderId);
  await assertCustomerInteractionExists(data.customerInteractionId);

  try {
    return await prisma.followup.create({
      data,
      select: followupSelect,
    });
  } catch (error) {
    if (isForeignKeyError(error)) {
      throw (await findMissingFollowupReferenceError(data)) ?? error;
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

export const listFollowups = async ({
  limit,
  cursor,
  dueDate,
  type,
  eventBookingId,
  serviceProviderId,
}: ListFollowupsInput): Promise<ListFollowupsResponse> => {
  const whereConditions: Prisma.FollowupWhereInput[] = [];
  const cursorWhere = buildCreatedAtDescCursorWhere(cursor);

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

  const followups = await prisma.followup.findMany({
    where:
      whereConditions.length === 0
        ? undefined
        : whereConditions.length === 1
          ? whereConditions[0]
          : {
              AND: whereConditions,
            },
    orderBy: buildCreatedAtDescCursorOrderBy(),
    take: limit + 1,
    select: followupSelect,
  });

  return buildCursorPage({
    items: followups,
    limit,
    getCursor: getCreatedAtCursor,
  });
};

export const deleteFollowup = async (id: string): Promise<void> => {
  try {
    await prisma.followup.delete({
      where: {
        id,
      },
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2025"
    ) {
      throw followupNotFoundError();
    }

    throw error;
  }
};

export const completeFollowup = async (id: string, data: CompleteFollowupInput): Promise<void> => {
  try {
    await prisma.$transaction(async (tx) => {
      // Read without a row lock only to discover which parents must be locked.
      // The row is re-read under FOR UPDATE after the parent lock phase.
      const candidate = await tx.followup.findUnique({
        where: { id },
        select: { type: true, eventBookingId: true },
      });
      if (candidate === null) throw followupNotFoundError();

      if (candidate.type === "BOOKING" && data.eventStatusId === null) {
        throw new HttpError(400, "eventStatusId is required for BOOKING followups.");
      }
      if (
        candidate.type === "BOOKING" &&
        (data.expectedEventBookingUpdatedAt === null || data.expectedEventStatusId === null)
      ) {
        throw new HttpError(
          400,
          "expectedEventBookingUpdatedAt and expectedEventStatusId are required for BOOKING followups.",
        );
      }
      if (candidate.type === "SERVICE" && data.eventStatusId !== null) {
        throw new HttpError(400, "eventStatusId is only allowed for BOOKING followups.");
      }
      if (
        candidate.type === "SERVICE" &&
        (data.expectedEventBookingUpdatedAt !== null || data.expectedEventStatusId !== null)
      ) {
        throw new HttpError(
          400,
          "Booking preconditions are only allowed for BOOKING followups.",
        );
      }

      // EventStatus deletion locks the status before checking EventBooking,
      // while EventBooking deletion locks the booking before checking Followup.
      // Matching Status -> Booking -> Followup avoids both inverse orders.
      if (data.eventStatusId !== null) {
        const statuses = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id"
          FROM "EventStatus"
          WHERE "id" = ${data.eventStatusId}
          FOR KEY SHARE
        `;
        if (statuses.length === 0) throw eventStatusNotFoundError();
      }

      if (candidate.eventBookingId !== null) {
        const bookings = await tx.$queryRaw<Array<{
          id: string;
          updatedAt: Date;
          eventStatusId: string;
        }>>`
          SELECT "id", "updatedAt", "eventStatusId"
          FROM "EventBooking"
          WHERE "id" = ${candidate.eventBookingId}
          FOR UPDATE
        `;
        const booking = bookings[0];
        if (booking === undefined) throw eventBookingNotFoundError();
        if (
          data.expectedEventBookingUpdatedAt === null ||
          data.expectedEventStatusId === null ||
          booking.updatedAt.getTime() !== data.expectedEventBookingUpdatedAt.getTime() ||
          booking.eventStatusId !== data.expectedEventStatusId
        ) {
          throw eventBookingChangedError();
        }
      }

      const followups = await tx.$queryRaw<Array<{
        id: string;
        type: FollowupType;
        eventBookingId: string | null;
      }>>`
        SELECT "id", "type", "eventBookingId"
        FROM "Followup"
        WHERE "id" = ${id}
        FOR UPDATE
      `;
      const followup = followups[0];
      if (followup === undefined) throw followupNotFoundError();

      if (
        followup.type !== candidate.type ||
        followup.eventBookingId !== candidate.eventBookingId
      ) {
        throw new Error("Followup references changed during completion.");
      }

      if (data.eventStatusId !== null && followup.eventBookingId !== null) {
        await tx.eventBooking.update({
          where: { id: followup.eventBookingId },
          data: { eventStatusId: data.eventStatusId },
        });
      }

      await tx.followup.delete({ where: { id } });
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
      throw followupNotFoundError();
    }

    if (isForeignKeyError(error)) {
      if (data.eventStatusId !== null) {
        const status = await prisma.eventStatus.findUnique({
          where: { id: data.eventStatusId },
          select: { id: true },
        });
        if (status === null) throw eventStatusNotFoundError();
      }

      const followup = await prisma.followup.findUnique({
        where: { id },
        select: { eventBookingId: true },
      });
      if (followup?.eventBookingId !== null && followup?.eventBookingId !== undefined) {
        const booking = await prisma.eventBooking.findUnique({
          where: { id: followup.eventBookingId },
          select: { id: true },
        });
        if (booking === null) throw eventBookingNotFoundError();
      }
    }

    throw error;
  }
};
