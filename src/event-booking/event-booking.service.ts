import type {
  EventBookingGetPayload,
  EventBookingSelect,
} from "../generated/prisma/models/EventBooking.js";
import { Prisma } from "../generated/prisma/client.js";
import type { EventBookingMode } from "../generated/prisma/enums.js";
import {
  createSuggestedFollowup,
  getNextFollowup,
  nextFollowupSelect,
  type NextFollowup,
} from "../followup/next-followup.js";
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
import { eventBookingNotFoundError, lockEventBooking, lockEventBookingForSave } from "./event-booking-lock.js";
import { updateLockedEventBooking } from "./event-booking-update.js";
import { assertServiceProvidersExist, saveWithServiceProviders, syncServices } from "./event-service-providers.js";
import { assertStatusForNewEvent } from "./event-status-rules.js";
import { assertTimesAllowed } from "./event-time-rules.js";
import { assertTypeForNewEvent } from "./event-type-rules.js";
import {
  serializeServiceConfiguration,
  serviceConfigurationSelect,
  type ServiceConfigurationResponse,
} from "./service-configuration.js";

export const eventBookingSelect = {
  id: true,
  createdAt: true,
  updatedAt: true,
  mode: true,
  eventStatusId: true,
  eventTypeId: true,
  bookingStart: true,
  bookingEnd: true,
  muhurat: true,
  customerName: true,
  phoneNumber1: true,
  phoneNumber2: true,
  phoneNumber3: true,
  referredBy: true,
} satisfies EventBookingSelect;

type EventBookingRecord = EventBookingGetPayload<{
  select: typeof eventBookingSelect;
}>;

const eventBookingDetailSelect = {
  ...eventBookingSelect,
  ...serviceConfigurationSelect,
  ...nextFollowupSelect,
  serviceProviders: {
    select: {
      id: true,
    },
    orderBy: {
      id: "asc",
    },
  },
  services: {
    select: {
      id: true,
      serviceProviderId: true,
      contractedAmount: true,
      customerPaidAmount: true,
      grossCommission: true,
      deduction: true,
      commissionPaidAmount: true,
    },
    orderBy: {
      serviceProviderId: "asc",
    },
  },
} satisfies EventBookingSelect;

type EventBookingDetailRecord = EventBookingGetPayload<{
  select: typeof eventBookingDetailSelect;
}>;

export type EventBookingPayload = {
  mode: EventBookingMode;
  eventStatusId: string;
  eventTypeId: string;
  bookingStart: Date;
  bookingEnd: Date;
  muhurat: Date | null;
  customerName: string;
  phoneNumber1: string;
  phoneNumber2: string | null;
  phoneNumber3: string | null;
  referredBy: string | null;
  serviceProviderIds: string[];
};

// Without a status, an update keeps the one that the event has.
export type EventBookingUpdatePayload = Omit<EventBookingPayload, "eventStatusId"> & {
  eventStatusId: string | undefined;
};

export type EventBookingResponse = EventBookingRecord;
export type EventBookingDetailResponse = Omit<
  EventBookingDetailRecord,
  "serviceProviders" | "services" | "followups" | keyof typeof serviceConfigurationSelect
> & {
  serviceProviderIds: string[];
  serviceConfiguration: ServiceConfigurationResponse;
  nextFollowup: NextFollowup;
  services: Array<{
    id: string;
    serviceProviderId: string;
    contractedAmount: string | null;
    customerPaidAmount: string | null;
    grossCommission: string | null;
    deduction: string | null;
    commissionPaidAmount: string | null;
  }>;
};
export type EventBookingListCursor = CreatedAtCursor;
export type ListEventBookingsInput = CursorPageParams<EventBookingListCursor> & {
  name: string | null;
  fromDate: Date | null;
  toDate: Date | null;
  phoneNumber: string | null;
};
export type ListEventBookingsResponse = CursorListResult<EventBookingResponse>;

const serializeDecimal = (value: Prisma.Decimal | null): string | null => {
  return value === null ? null : value.toFixed(2);
};

const serializeEventBookingDetail = (
  eventBooking: EventBookingDetailRecord,
): EventBookingDetailResponse => {
  const { serviceProviders, services, serviceMode, serviceCategories, followups, ...eventBookingData } = eventBooking;

  return {
    ...eventBookingData,
    serviceProviderIds: serviceProviders.map((serviceProvider) => serviceProvider.id),
    serviceConfiguration: serializeServiceConfiguration({ serviceMode, serviceCategories }),
    nextFollowup: getNextFollowup({ createdAt: eventBooking.createdAt, followups }),
    services: services.map((service) => ({
      id: service.id,
      serviceProviderId: service.serviceProviderId,
      contractedAmount: serializeDecimal(service.contractedAmount),
      customerPaidAmount: serializeDecimal(service.customerPaidAmount),
      grossCommission: serializeDecimal(service.grossCommission),
      deduction: serializeDecimal(service.deduction),
      commissionPaidAmount: serializeDecimal(service.commissionPaidAmount),
    })),
  };
};

export const listEventBookings = async ({
  limit,
  cursor,
  name,
  fromDate,
  toDate,
  phoneNumber,
}: ListEventBookingsInput): Promise<ListEventBookingsResponse> => {
  const whereConditions: Prisma.EventBookingWhereInput[] = [];
  const cursorWhere = buildCreatedAtDescCursorWhere(cursor);

  if (cursorWhere !== undefined) {
    whereConditions.push(cursorWhere);
  }

  if (name !== null) {
    whereConditions.push({
      customerName: {
        contains: name,
        mode: "insensitive",
      },
    });
  }

  if (phoneNumber !== null) {
    whereConditions.push({
      OR: [
        {
          phoneNumber1: phoneNumber,
        },
        {
          phoneNumber2: phoneNumber,
        },
        {
          phoneNumber3: phoneNumber,
        },
      ],
    });
  }

  if (fromDate !== null) {
    whereConditions.push({
      bookingEnd: {
        gte: fromDate,
      },
    });
  }

  if (toDate !== null) {
    whereConditions.push({
      bookingStart: {
        lte: toDate,
      },
    });
  }

  const eventBookings = await prisma.eventBooking.findMany({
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
    select: eventBookingSelect,
  });

  return buildCursorPage({
    items: eventBookings,
    limit,
    getCursor: getCreatedAtCursor,
  });
};

export const getEventBookingById = async (
  id: string,
  client: Prisma.TransactionClient = prisma,
): Promise<EventBookingDetailResponse> => {
  const eventBooking = await client.eventBooking.findUnique({
    where: {
      id,
    },
    select: eventBookingDetailSelect,
  });

  if (eventBooking === null) {
    throw eventBookingNotFoundError();
  }

  return serializeEventBookingDetail(eventBooking);
};

/** Makes the event with its services and its first follow-up. Needs a transaction of saveWithServiceProviders. */
export const createEventBookingWithin = async (
  tx: Prisma.TransactionClient,
  { serviceProviderIds, ...details }: EventBookingPayload & { requestId?: string; requestCallId?: string },
): Promise<EventBookingResponse> => {
  await assertStatusForNewEvent(tx, details.eventStatusId);
  await assertTypeForNewEvent(tx, details.eventTypeId);
  await assertServiceProvidersExist(tx, serviceProviderIds);

  const eventBooking = await tx.eventBooking.create({
    data: { ...details, serviceProviders: { connect: serviceProviderIds.map((id) => ({ id })) } },
    select: eventBookingSelect,
  });
  await syncServices(tx, eventBooking.id, serviceProviderIds);
  await createSuggestedFollowup(tx, eventBooking.id);

  return eventBooking;
};

export const createEventBooking = (payload: EventBookingPayload): Promise<EventBookingResponse> =>
  saveWithServiceProviders(payload.serviceProviderIds, (tx) => createEventBookingWithin(tx, payload));

const readEventBooking = (tx: Prisma.TransactionClient, id: string): Promise<EventBookingResponse> =>
  tx.eventBooking.findUniqueOrThrow({ where: { id }, select: eventBookingSelect });

export const changeEventBookingStatus = (id: string, eventStatusId: string): Promise<EventBookingResponse> =>
  prisma.$transaction(async (tx) => {
    const current = await lockEventBooking(tx, id);
    await updateLockedEventBooking(tx, id, current, { details: { eventStatusId } });

    return readEventBooking(tx, id);
  });

export const updateEventBooking = (
  id: string,
  { serviceProviderIds, ...details }: EventBookingUpdatePayload,
  { mayChangeTimes }: { mayChangeTimes: boolean },
): Promise<EventBookingResponse> =>
  saveWithServiceProviders(serviceProviderIds, async (tx) => {
    const current = await lockEventBookingForSave(tx, id);
    assertTimesAllowed(current, details, mayChangeTimes);
    await updateLockedEventBooking(tx, id, current, { details, serviceProviderIds });

    return readEventBooking(tx, id);
  });

export const deleteEventBooking = (id: string): Promise<void> =>
  prisma.$transaction(async (tx) => {
    await lockEventBooking(tx, id);
    await tx.followup.deleteMany({ where: { eventBookingId: id } });
    await tx.eventBooking.delete({ where: { id } });
  });
