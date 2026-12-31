import type {
  EventBookingGetPayload,
  EventBookingSelect,
} from "../generated/prisma/models/EventBooking.js";
import { Prisma } from "../generated/prisma/client.js";
import type { EventBookingMode } from "../generated/prisma/enums.js";
import { HttpError } from "../auth/http-error.js";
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
import { lockServicesPaidTotals } from "../payment/paid-totals.js";
import {
  assertStatusChangeAllowed,
  assertStatusForNewEvent,
  mustHaveCompleteServices,
} from "./event-status-rules.js";
import { assertTypeChangeAllowed, assertTypeForNewEvent } from "./event-type-rules.js";
import {
  assertServicesComplete,
  serializeServiceConfiguration,
  serviceConfigurationSelect,
  type ServiceConfigurationResponse,
} from "./service-configuration.js";

const eventBookingSelect = {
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

const serviceProviderNotFoundError = () => new HttpError(404, "Service provider not found.");
const eventBookingNotFoundError = () => new HttpError(404, "Event booking not found.");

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

const assertServiceProvidersExist = async (
  tx: Prisma.TransactionClient,
  serviceProviderIds: string[],
): Promise<void> => {
  if (serviceProviderIds.length === 0) {
    return;
  }

  const serviceProviders = await tx.serviceProvider.findMany({
    where: {
      id: {
        in: serviceProviderIds,
      },
    },
    select: {
      id: true,
    },
  });

  if (serviceProviders.length !== serviceProviderIds.length) {
    throw serviceProviderNotFoundError();
  }
};

// Only service providers can have disappeared: the event's status and type are locked, or the event has them already.
const findMissingReferenceError = async (serviceProviderIds: string[]): Promise<HttpError | null> => {
  const count = await prisma.serviceProvider.count({ where: { id: { in: serviceProviderIds } } });

  return count === serviceProviderIds.length ? null : serviceProviderNotFoundError();
};

const isForeignKeyError = (error: unknown): boolean => {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003";
};

const buildServiceRows = (
  eventBookingId: string,
  serviceProviderIds: string[],
): Array<{
  eventBookingId: string;
  serviceProviderId: string;
  contractedAmount: null;
  customerPaidAmount: null;
  grossCommission: null;
  deduction: null;
  commissionPaidAmount: null;
}> => {
  return serviceProviderIds.map((serviceProviderId) => ({
    eventBookingId,
    serviceProviderId,
    contractedAmount: null,
    customerPaidAmount: null,
    grossCommission: null,
    deduction: null,
    commissionPaidAmount: null,
  }));
};

// Until the transaction ends, payments for these services wait. That can't end in a deadlock: a payment locks only its
// own service, and never the event.
const assertServicesCanGo = async (tx: Prisma.TransactionClient, serviceIds: string[]): Promise<void> => {
  await lockServicesPaidTotals(tx, serviceIds);
  // A query of its own, because the one that locks doesn't see payments that were saved while it waited.
  const servicesWithPayments = await tx.service.findMany({
    where: { id: { in: serviceIds }, payments: { some: { removedAt: null } } },
    select: { serviceProvider: { select: { name: true } } },
  });

  if (servicesWithPayments.length > 0) {
    const names = servicesWithPayments
      .map(({ serviceProvider }) => serviceProvider.name)
      .sort((left, right) => left.localeCompare(right, "en"))
      .join(", ");

    throw new HttpError(
      409,
      `${names} can't be taken off this event, because payments are recorded for them.`,
    );
  }
};

const syncServicesForEventBooking = async (
  tx: Prisma.TransactionClient,
  eventBookingId: string,
  serviceProviderIds: string[],
): Promise<void> => {
  const existingServices = await tx.service.findMany({
    where: {
      eventBookingId,
    },
    select: {
      id: true,
      serviceProviderId: true,
    },
  });

  const nextProviderIds = new Set(serviceProviderIds);
  const existingProviderIds = new Set(
    existingServices.map((service) => service.serviceProviderId),
  );

  const providerIdsToCreate = serviceProviderIds.filter(
    (serviceProviderId) => !existingProviderIds.has(serviceProviderId),
  );
  const serviceIdsToDelete = existingServices
    .filter((service) => !nextProviderIds.has(service.serviceProviderId))
    .map((service) => service.id);

  if (providerIdsToCreate.length > 0) {
    await tx.service.createMany({
      data: buildServiceRows(eventBookingId, providerIdsToCreate),
    });
  }

  if (serviceIdsToDelete.length > 0) {
    await assertServicesCanGo(tx, serviceIdsToDelete);
    await tx.service.deleteMany({
      where: {
        id: {
          in: serviceIdsToDelete,
        },
      },
    });
  }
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

export const createEventBooking = async (
  data: EventBookingPayload,
): Promise<EventBookingResponse> => {
  const { serviceProviderIds, ...eventBookingData } = data;

  try {
    return await prisma.$transaction(async (tx) => {
      await assertStatusForNewEvent(tx, data.eventStatusId);
      await assertTypeForNewEvent(tx, data.eventTypeId);
      await assertServiceProvidersExist(tx, serviceProviderIds);

      const eventBooking = await tx.eventBooking.create({
        data: {
          ...eventBookingData,
          serviceProviders: {
            connect: serviceProviderIds.map((id) => ({ id })),
          },
        },
        select: eventBookingSelect,
      });

      if (serviceProviderIds.length > 0) {
        await tx.service.createMany({
          data: buildServiceRows(eventBooking.id, serviceProviderIds),
        });
      }

      await createSuggestedFollowup(tx, eventBooking.id);

      return eventBooking;
    });
  } catch (error) {
    if (isForeignKeyError(error)) {
      throw (await findMissingReferenceError(serviceProviderIds)) ?? error;
    }

    throw error;
  }
};

// Until the transaction ends, other changes to this event and to its follow-ups wait, but payments for it can still be
// added. Lock the event before any of its follow-ups, because two different orders could end in a deadlock.
export const lockEventBooking = async (
  tx: Prisma.TransactionClient,
  id: string,
): Promise<{ eventStatusId: string; eventTypeId: string }> => {
  const [eventBooking] = await tx.$queryRaw<Array<{ eventStatusId: string; eventTypeId: string }>>`
    SELECT "eventStatusId", "eventTypeId" FROM "EventBooking" WHERE "id" = ${id} FOR NO KEY UPDATE
  `;

  if (eventBooking === undefined) {
    throw eventBookingNotFoundError();
  }

  return eventBooking;
};

/** The event must be locked. Its updatedAt changes even when the status stays the same. */
export const changeLockedEventBookingStatus = async (
  tx: Prisma.TransactionClient,
  id: string,
  currentStatusId: string,
  nextStatusId: string,
): Promise<EventBookingResponse> => {
  await assertStatusChangeAllowed(tx, currentStatusId, nextStatusId);

  if (await mustHaveCompleteServices(tx, id, currentStatusId, nextStatusId)) {
    await assertServicesComplete(tx, id);
  }

  return tx.eventBooking.update({
    where: { id },
    data: { eventStatusId: nextStatusId },
    select: eventBookingSelect,
  });
};

export const changeEventBookingStatus = (
  id: string,
  eventStatusId: string,
): Promise<EventBookingResponse> =>
  prisma.$transaction(async (tx) => {
    const current = await lockEventBooking(tx, id);

    return changeLockedEventBookingStatus(tx, id, current.eventStatusId, eventStatusId);
  });

export const updateEventBooking = async (
  id: string,
  data: EventBookingUpdatePayload,
): Promise<EventBookingResponse> => {
  const { serviceProviderIds, ...eventBookingData } = data;

  try {
    return await prisma.$transaction(async (tx) => {
      const current = await lockEventBooking(tx, id);
      const nextStatusId = data.eventStatusId ?? current.eventStatusId;
      await assertStatusChangeAllowed(tx, current.eventStatusId, nextStatusId);
      const needsCompleteServices = await mustHaveCompleteServices(tx, id, current.eventStatusId, nextStatusId);
      await assertTypeChangeAllowed(tx, current.eventTypeId, data.eventTypeId);
      await assertServiceProvidersExist(tx, serviceProviderIds);

      const existingEventBooking = await tx.eventBooking.findUniqueOrThrow({
        where: {
          id,
        },
        select: {
          serviceProviders: {
            select: {
              id: true,
            },
          },
          services: {
            select: {
              serviceProviderId: true,
            },
          },
        },
      });

      const updatedEventBooking = await tx.eventBooking.update({
        where: {
          id,
        },
        data: {
          ...eventBookingData,
          serviceProviders: {
            set: serviceProviderIds.map((providerId) => ({ id: providerId })),
          },
        },
        select: eventBookingSelect,
      });

      const currentProviderIds = new Set(
        existingEventBooking.serviceProviders.map((provider) => provider.id),
      );
      const currentServiceProviderIds = new Set(
        existingEventBooking.services.map((service) => service.serviceProviderId),
      );
      const nextProviderIds = new Set(serviceProviderIds);
      const needsServiceSync =
        serviceProviderIds.some((serviceProviderId) => !currentProviderIds.has(serviceProviderId)) ||
        serviceProviderIds.some((serviceProviderId) => !currentServiceProviderIds.has(serviceProviderId)) ||
        existingEventBooking.services.some(
          (service) => !nextProviderIds.has(service.serviceProviderId),
        );

      if (needsServiceSync) {
        await syncServicesForEventBooking(tx, id, serviceProviderIds);
      }

      if (needsCompleteServices) {
        await assertServicesComplete(tx, id);
      }

      return updatedEventBooking;
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2025"
    ) {
      // The event is locked, so only a service provider can have disappeared.
      throw serviceProviderNotFoundError();
    }

    if (isForeignKeyError(error)) {
      throw (await findMissingReferenceError(serviceProviderIds)) ?? error;
    }

    throw error;
  }
};

export const deleteEventBooking = (id: string): Promise<void> =>
  prisma.$transaction(async (tx) => {
    await lockEventBooking(tx, id);
    await tx.followup.deleteMany({ where: { eventBookingId: id } });
    await tx.eventBooking.delete({ where: { id } });
  });
