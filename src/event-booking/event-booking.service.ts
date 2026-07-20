import { createHash } from "node:crypto";

import type {
  EventBookingGetPayload,
  EventBookingSelect,
} from "../generated/prisma/models/EventBooking.js";
import { Prisma } from "../generated/prisma/client.js";
import type { EventBookingMode } from "../generated/prisma/enums.js";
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
      createdAt: true,
      updatedAt: true,
      serviceProviderId: true,
      contractedAmount: true,
      customerPaidAmount: true,
      grossCommission: true,
      deduction: true,
      commissionPaidAmount: true,
      invoiceFileId: true,
      invoiceFile: {
        select: {
          id: true,
          gcsPath: true,
          extension: true,
          originalName: true,
          eventBookingId: true,
          createdAt: true,
          updatedAt: true,
        },
      },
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

export type UpdateEventBookingInput = EventBookingPayload & {
  replaceServiceProviders: boolean;
  expectedUpdatedAt: Date;
};
export type AddEventBookingServiceProvidersInput = {
  serviceProviderIdsToAdd: string[];
  expectedUpdatedAt: Date;
};

export type EventBookingResponse = EventBookingRecord;
export type CreateEventBookingResult = {
  eventBooking: EventBookingResponse;
  idempotencyReplay: boolean;
};
export type EventBookingDetailResponse = Omit<
  EventBookingDetailRecord,
  "serviceProviders" | "services"
> & {
  serviceProviderIds: string[];
  services: Array<{
    id: string;
    createdAt: Date;
    updatedAt: Date;
    serviceProviderId: string;
    contractedAmount: string | null;
    customerPaidAmount: string | null;
    grossCommission: string | null;
    deduction: string | null;
    commissionPaidAmount: string | null;
    invoiceFileId: string | null;
    invoiceFile: {
      id: string;
      gcsPath: string;
      extension: string;
      originalName: string | null;
      eventBookingId: string | null;
      createdAt: Date;
      updatedAt: Date;
    } | null;
  }>;
};
export type EventBookingListCursor = CreatedAtCursor;
type EventBookingRangeBoundary = {
  instant: Date;
  inclusive: boolean;
};
export type ListEventBookingsInput = CursorPageParams<EventBookingListCursor> & {
  name: string | null;
  bookingEndBoundary: EventBookingRangeBoundary | null;
  bookingStartBoundary: EventBookingRangeBoundary | null;
  phoneNumber: string | null;
};
export type ListEventBookingsResponse = CursorListResult<EventBookingResponse>;

const eventStatusNotFoundError = () => new HttpError(404, "Event status not found.");
const eventTypeNotFoundError = () => new HttpError(404, "Event type not found.");
const serviceProviderNotFoundError = () => new HttpError(404, "Service provider not found.");
const eventBookingNotFoundError = () => new HttpError(404, "Event booking not found.");
const eventBookingChangedError = () =>
  new HttpError(409, "Event booking changed. Reload and retry.");
const eventBookingFinancialDataError = () =>
  new HttpError(
    409,
    "Cannot delete event booking while its services contain financial data or payments.",
  );
const idempotencyPayloadConflictError = () => new HttpError(
  409,
  "Idempotency-Key has already been used with a different event booking payload.",
);

const serializeDecimal = (value: Prisma.Decimal | null): string | null => {
  return value === null ? null : value.toFixed(2);
};

const serializeEventBookingDetail = (
  eventBooking: EventBookingDetailRecord,
): EventBookingDetailResponse => {
  const { serviceProviders, services, ...eventBookingData } = eventBooking;

  return {
    ...eventBookingData,
    serviceProviderIds: serviceProviders.map((serviceProvider) => serviceProvider.id),
    services: services.map((service) => ({
      id: service.id,
      createdAt: service.createdAt,
      updatedAt: service.updatedAt,
      serviceProviderId: service.serviceProviderId,
      contractedAmount: serializeDecimal(service.contractedAmount),
      customerPaidAmount: serializeDecimal(service.customerPaidAmount),
      grossCommission: serializeDecimal(service.grossCommission),
      deduction: serializeDecimal(service.deduction),
      commissionPaidAmount: serializeDecimal(service.commissionPaidAmount),
      invoiceFileId: service.invoiceFileId,
      invoiceFile: service.invoiceFile,
    })),
  };
};

const assertEventStatusExists = async (eventStatusId: string): Promise<void> => {
  const eventStatus = await prisma.eventStatus.findUnique({
    where: {
      id: eventStatusId,
    },
    select: {
      id: true,
    },
  });

  if (eventStatus === null) {
    throw eventStatusNotFoundError();
  }
};

const assertEventTypeExists = async (eventTypeId: string): Promise<void> => {
  const eventType = await prisma.eventType.findUnique({
    where: {
      id: eventTypeId,
    },
    select: {
      id: true,
    },
  });

  if (eventType === null) {
    throw eventTypeNotFoundError();
  }
};

const assertServiceProvidersExist = async (serviceProviderIds: string[]): Promise<void> => {
  if (serviceProviderIds.length === 0) {
    return;
  }

  const serviceProviders = await prisma.serviceProvider.findMany({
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

const assertReferencesExist = async (data: EventBookingPayload): Promise<void> => {
  await assertEventStatusExists(data.eventStatusId);
  await assertEventTypeExists(data.eventTypeId);
  await assertServiceProvidersExist(data.serviceProviderIds);
};

const findMissingReferenceError = async (
  data: EventBookingPayload,
): Promise<HttpError | null> => {
  const eventStatus = await prisma.eventStatus.findUnique({
    where: {
      id: data.eventStatusId,
    },
    select: {
      id: true,
    },
  });

  if (eventStatus === null) {
    return eventStatusNotFoundError();
  }

  const eventType = await prisma.eventType.findUnique({
    where: {
      id: data.eventTypeId,
    },
    select: {
      id: true,
    },
  });

  if (eventType === null) {
    return eventTypeNotFoundError();
  }

  if (data.serviceProviderIds.length === 0) {
    return null;
  }

  const serviceProviders = await prisma.serviceProvider.findMany({
    where: {
      id: {
        in: data.serviceProviderIds,
      },
    },
    select: {
      id: true,
    },
  });

  if (serviceProviders.length !== data.serviceProviderIds.length) {
    return serviceProviderNotFoundError();
  }

  return null;
};

const isForeignKeyError = (error: unknown): boolean => {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003";
};

const isMissingRecordError = (error: unknown): boolean => {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025";
};

const isUniqueConstraintError = (error: unknown): boolean => {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
};

const findMissingUpdateReferenceError = async (
  id: string,
  data: EventBookingPayload,
): Promise<HttpError | null> => {
  const eventBooking = await prisma.eventBooking.findUnique({
    where: { id },
    select: { id: true },
  });
  if (eventBooking === null) {
    return eventBookingNotFoundError();
  }

  return findMissingReferenceError(data);
};

const hashEventBookingPayload = (data: EventBookingPayload): string => {
  const normalizedPayload = {
    mode: data.mode,
    eventStatusId: data.eventStatusId,
    eventTypeId: data.eventTypeId,
    bookingStart: data.bookingStart.toISOString(),
    bookingEnd: data.bookingEnd.toISOString(),
    muhurat: data.muhurat?.toISOString() ?? null,
    customerName: data.customerName,
    phoneNumber1: data.phoneNumber1,
    phoneNumber2: data.phoneNumber2,
    phoneNumber3: data.phoneNumber3,
    referredBy: data.referredBy,
    serviceProviderIds: [...data.serviceProviderIds].sort(),
  };

  return createHash("sha256")
    .update("event-booking-create-v1\0")
    .update(JSON.stringify(normalizedPayload))
    .digest("hex");
};

const eventBookingSnapshot = (
  eventBooking: EventBookingRecord,
): Prisma.InputJsonValue => {
  return JSON.parse(JSON.stringify(eventBooking)) as Prisma.InputJsonValue;
};

const eventBookingFromSnapshot = (value: Prisma.JsonValue): EventBookingResponse => {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new Error("Stored event-booking idempotency response is invalid.");
  }

  const snapshot = value as Record<string, Prisma.JsonValue>;
  const requiredStrings = [
    "id",
    "createdAt",
    "updatedAt",
    "mode",
    "eventStatusId",
    "eventTypeId",
    "bookingStart",
    "bookingEnd",
    "customerName",
    "phoneNumber1",
  ] as const;
  if (requiredStrings.some((key) => typeof snapshot[key] !== "string")) {
    throw new Error("Stored event-booking idempotency response is incomplete.");
  }

  const nullableStrings = [
    "muhurat",
    "phoneNumber2",
    "phoneNumber3",
    "referredBy",
  ] as const;
  if (nullableStrings.some((key) => snapshot[key] !== null && typeof snapshot[key] !== "string")) {
    throw new Error("Stored event-booking idempotency response has invalid optional fields.");
  }

  return {
    id: snapshot.id as string,
    createdAt: new Date(snapshot.createdAt as string),
    updatedAt: new Date(snapshot.updatedAt as string),
    mode: snapshot.mode as EventBookingMode,
    eventStatusId: snapshot.eventStatusId as string,
    eventTypeId: snapshot.eventTypeId as string,
    bookingStart: new Date(snapshot.bookingStart as string),
    bookingEnd: new Date(snapshot.bookingEnd as string),
    muhurat: snapshot.muhurat === null ? null : new Date(snapshot.muhurat as string),
    customerName: snapshot.customerName as string,
    phoneNumber1: snapshot.phoneNumber1 as string,
    phoneNumber2: snapshot.phoneNumber2 as string | null,
    phoneNumber3: snapshot.phoneNumber3 as string | null,
    referredBy: snapshot.referredBy as string | null,
  };
};

const findIdempotencyReplay = async (
  idempotencyKey: string,
  requestHash: string,
): Promise<CreateEventBookingResult | null> => {
  const creationRequest = await prisma.eventBookingCreationRequest.findUnique({
    where: {
      idempotencyKey,
    },
    select: {
      requestHash: true,
      responseSnapshot: true,
    },
  });

  if (creationRequest === null) {
    return null;
  }

  if (creationRequest.requestHash !== requestHash) {
    throw idempotencyPayloadConflictError();
  }

  return {
    eventBooking: eventBookingFromSnapshot(creationRequest.responseSnapshot),
    idempotencyReplay: true,
  };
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

const syncServicesForEventBooking = async (
  tx: Prisma.TransactionClient,
  eventBookingId: string,
  serviceProviderIds: string[],
): Promise<void> => {
  // Payment inserts take a key-share lock on their parent Service row. Locking
  // every candidate row before checking payment counts makes replacement
  // serialize with an in-flight payment: either the payment commits and is
  // observed below, or the service is deleted first and the payment FK fails.
  await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "Service"
    WHERE "eventBookingId" = ${eventBookingId}
    ORDER BY "id"
    FOR UPDATE
  `;

  const existingServices = await tx.service.findMany({
    where: {
      eventBookingId,
    },
    select: {
      id: true,
      serviceProviderId: true,
      contractedAmount: true,
      customerPaidAmount: true,
      grossCommission: true,
      deduction: true,
      commissionPaidAmount: true,
      invoiceFileId: true,
      _count: { select: { payments: true } },
    },
  });

  const nextProviderIds = new Set(serviceProviderIds);
  const existingProviderIds = new Set(
    existingServices.map((service) => service.serviceProviderId),
  );

  const providerIdsToCreate = serviceProviderIds.filter(
    (serviceProviderId) => !existingProviderIds.has(serviceProviderId),
  );
  const providerIdsToDelete = existingServices
    .map((service) => service.serviceProviderId)
    .filter((serviceProviderId) => !nextProviderIds.has(serviceProviderId));

  const populatedService = existingServices.find((service) => {
    if (!providerIdsToDelete.includes(service.serviceProviderId)) return false;
    if (service._count.payments > 0) return true;
    if (service.invoiceFileId !== null) return true;

    // Ledger aggregate columns are intentionally left at decimal zero after the
    // final payment is deleted. Zero carries no financial information and must
    // not permanently pin an otherwise empty provider to the booking.
    return [
      service.contractedAmount,
      service.customerPaidAmount,
      service.grossCommission,
      service.deduction,
      service.commissionPaidAmount,
    ].some((value) => value !== null && !value.isZero());
  });
  if (populatedService !== undefined) {
    throw new HttpError(409, "Cannot remove a service provider whose service contains financial data or payments.");
  }

  if (providerIdsToCreate.length > 0) {
    await tx.service.createMany({
      data: buildServiceRows(eventBookingId, providerIdsToCreate),
      skipDuplicates: true,
    });
  }

  if (providerIdsToDelete.length > 0) {
    await tx.service.deleteMany({
      where: {
        eventBookingId,
        serviceProviderId: {
          in: providerIdsToDelete,
        },
      },
    });
  }
};

export const listEventBookings = async ({
  limit,
  cursor,
  name,
  bookingEndBoundary,
  bookingStartBoundary,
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

  if (bookingEndBoundary !== null) {
    whereConditions.push({
      bookingEnd: bookingEndBoundary.inclusive
        ? { gte: bookingEndBoundary.instant }
        : { gt: bookingEndBoundary.instant },
    });
  }

  if (bookingStartBoundary !== null) {
    whereConditions.push({
      bookingStart: bookingStartBoundary.inclusive
        ? { lte: bookingStartBoundary.instant }
        : { lt: bookingStartBoundary.instant },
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
): Promise<EventBookingDetailResponse> => {
  const eventBooking = await prisma.eventBooking.findUnique({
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
  return (await createEventBookingIdempotently(data, null)).eventBooking;
};

export const createEventBookingIdempotently = async (
  data: EventBookingPayload,
  idempotencyKey: string | null,
): Promise<CreateEventBookingResult> => {
  const requestHash = idempotencyKey === null ? null : hashEventBookingPayload(data);

  if (idempotencyKey !== null && requestHash !== null) {
    const replay = await findIdempotencyReplay(idempotencyKey, requestHash);
    if (replay !== null) {
      return replay;
    }
  }

  await assertReferencesExist(data);
  const { serviceProviderIds, ...eventBookingData } = data;

  try {
    const eventBooking = await prisma.$transaction(async (tx) => {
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

      if (idempotencyKey !== null && requestHash !== null) {
        await tx.eventBookingCreationRequest.create({
          data: {
            idempotencyKey,
            requestHash,
            eventBookingId: eventBooking.id,
            responseSnapshot: eventBookingSnapshot(eventBooking),
          },
        });
      }

      return eventBooking;
    });

    return {
      eventBooking,
      idempotencyReplay: false,
    };
  } catch (error) {
    if (idempotencyKey !== null && requestHash !== null && isUniqueConstraintError(error)) {
      const replay = await findIdempotencyReplay(idempotencyKey, requestHash);
      if (replay !== null) {
        return replay;
      }
    }

    if (isForeignKeyError(error) || isMissingRecordError(error)) {
      throw (await findMissingReferenceError(data)) ?? error;
    }

    throw error;
  }
};

export const updateEventBooking = async (
  id: string,
  data: UpdateEventBookingInput,
): Promise<EventBookingResponse> => {
  await assertReferencesExist(data);
  const {
    serviceProviderIds,
    replaceServiceProviders,
    expectedUpdatedAt,
    ...eventBookingData
  } = data;

  try {
    return await prisma.$transaction(async (tx) => {
      // Serialize all provider-set changes for one booking. The provider state
      // must be read only after this lock; reading it before the transaction
      // lets two additive updates overwrite each other with stale snapshots.
      const lockedEventBookings = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM "EventBooking"
        WHERE "id" = ${id}
        FOR UPDATE
      `;
      if (lockedEventBookings.length === 0) {
        throw eventBookingNotFoundError();
      }

      const existingEventBooking = await tx.eventBooking.findUnique({
        where: { id },
        select: {
          updatedAt: true,
          serviceProviders: { select: { id: true } },
          services: { select: { serviceProviderId: true } },
        },
      });
      if (existingEventBooking === null) {
        throw eventBookingNotFoundError();
      }
      if (existingEventBooking.updatedAt.getTime() !== expectedUpdatedAt.getTime()) {
        throw eventBookingChangedError();
      }

      const currentIds = [
        ...existingEventBooking.serviceProviders.map((provider) => provider.id),
        ...existingEventBooking.services.map((service) => service.serviceProviderId),
      ];
      const nextServiceProviderIds = replaceServiceProviders
        ? serviceProviderIds
        : [...new Set([...currentIds, ...serviceProviderIds])];

      const updatedEventBooking = await tx.eventBooking.update({
        where: {
          id,
        },
        data: {
          ...eventBookingData,
          serviceProviders: {
            ...(replaceServiceProviders
              ? { set: nextServiceProviderIds.map((providerId) => ({ id: providerId })) }
              : { connect: nextServiceProviderIds.map((providerId) => ({ id: providerId })) }),
          },
        },
        select: eventBookingSelect,
      });

      await syncServicesForEventBooking(tx, id, nextServiceProviderIds);

      return updatedEventBooking;
    });
  } catch (error) {
    if (isMissingRecordError(error)) {
      throw (await findMissingUpdateReferenceError(id, data)) ?? error;
    }

    if (isForeignKeyError(error)) {
      const missingReferenceError = await findMissingReferenceError(data);
      if (missingReferenceError !== null) {
        throw missingReferenceError;
      }

      throw new HttpError(
        409,
        "Cannot remove a service provider whose service contains financial data or payments.",
      );
    }

    throw error;
  }
};

export const addEventBookingServiceProviders = async (
  id: string,
  data: AddEventBookingServiceProvidersInput,
): Promise<EventBookingDetailResponse> => {
  await assertServiceProvidersExist(data.serviceProviderIdsToAdd);

  try {
    return await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "EventBooking" WHERE "id" = ${id} FOR UPDATE
      `;
      if (locked.length === 0) throw eventBookingNotFoundError();

      const current = await tx.eventBooking.findUnique({
        where: { id },
        select: {
          updatedAt: true,
          serviceProviders: { select: { id: true } },
          services: { select: { serviceProviderId: true } },
        },
      });
      if (current === null) throw eventBookingNotFoundError();
      if (current.updatedAt.getTime() !== data.expectedUpdatedAt.getTime()) {
        throw eventBookingChangedError();
      }

      const nextIds = [...new Set([
        ...current.serviceProviders.map((provider) => provider.id),
        ...current.services.map((service) => service.serviceProviderId),
        ...data.serviceProviderIdsToAdd,
      ])];
      await tx.eventBooking.update({
        where: { id },
        data: {
          // Prisma does not advance @updatedAt for a relation-only mutation.
          // Bump it explicitly so the version precondition cannot be reused
          // after providers have been added.
          updatedAt: new Date(Math.max(Date.now(), current.updatedAt.getTime() + 1)),
          serviceProviders: {
            connect: data.serviceProviderIdsToAdd.map((providerId) => ({ id: providerId })),
          },
        },
      });
      await syncServicesForEventBooking(tx, id, nextIds);

      const updated = await tx.eventBooking.findUnique({
        where: { id },
        select: eventBookingDetailSelect,
      });
      if (updated === null) throw eventBookingNotFoundError();
      return serializeEventBookingDetail(updated);
    });
  } catch (error) {
    if (isForeignKeyError(error) || isMissingRecordError(error)) {
      const exists = await prisma.eventBooking.findUnique({ where: { id }, select: { id: true } });
      if (exists === null) throw eventBookingNotFoundError();
      await assertServiceProvidersExist(data.serviceProviderIdsToAdd);
    }
    throw error;
  }
};

export const deleteEventBooking = async (id: string): Promise<void> => {
  try {
    await prisma.$transaction(async (tx) => {
      const lockedEventBookings = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM "EventBooking"
        WHERE "id" = ${id}
        FOR UPDATE
      `;
      if (lockedEventBookings.length === 0) {
        throw eventBookingNotFoundError();
      }

      await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM "Service"
        WHERE "eventBookingId" = ${id}
        ORDER BY "id"
        FOR UPDATE
      `;
      const services = await tx.service.findMany({
        where: { eventBookingId: id },
        select: {
          contractedAmount: true,
          customerPaidAmount: true,
          grossCommission: true,
          deduction: true,
          commissionPaidAmount: true,
          invoiceFileId: true,
          _count: { select: { payments: true } },
        },
      });
      const containsFinancialData = services.some((service) => {
        return service._count.payments > 0 || service.invoiceFileId !== null || [
          service.contractedAmount,
          service.customerPaidAmount,
          service.grossCommission,
          service.deduction,
          service.commissionPaidAmount,
        ].some((value) => value !== null && !value.isZero());
      });
      if (containsFinancialData) {
        throw eventBookingFinancialDataError();
      }

      await tx.eventBooking.delete({ where: { id } });
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2025"
    ) {
      throw eventBookingNotFoundError();
    }

    if (isForeignKeyError(error)) {
      throw new HttpError(
        409,
        "Cannot delete event booking while followups or payments reference it.",
      );
    }

    throw error;
  }
};
