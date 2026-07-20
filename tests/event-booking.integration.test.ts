import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Prisma } from "../src/generated/prisma/client.js";
import { EventBookingMode } from "../src/generated/prisma/enums.js";
import { prisma } from "../src/lib/prisma.js";
import {
  api,
  registerAndAuthenticate,
  setupIntegrationTestLifecycle,
  waitForBlockedByBackendPid,
} from "./integration-test-utils.js";

const eventBookingTableExists = await (async () => {
  const result = await prisma.$queryRaw<Array<{ exists: boolean }>>`
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.tables
      WHERE table_schema = current_schema()
        AND table_name = 'EventBooking'
    ) AS "exists"
  `;

  return result[0]?.exists ?? false;
})();

const createReferences = async () => {
  const eventStatus = await prisma.eventStatus.create({
    data: {
      name: `Event Status ${crypto.randomUUID()}`,
    },
  });
  const eventType = await prisma.eventType.create({
    data: {
      name: `Event Type ${crypto.randomUUID()}`,
    },
  });

  return {
    eventStatus,
    eventType,
  };
};

const createServiceProviderRecord = async (name: string) => {
  return prisma.serviceProvider.create({
    data: {
      name,
      email: `${crypto.randomUUID()}@example.com`,
      commissionRate: 13,
    },
  });
};

type EventBookingPayloadOverrides = Partial<{
  mode: EventBookingMode;
  eventStatusId: string;
  eventTypeId: string;
  bookingStart: string;
  bookingEnd: string;
  muhurat: string | null;
  customerName: string;
  phoneNumber1: string;
  phoneNumber2: string | null;
  phoneNumber3: string | null;
  referredBy: string | null;
  serviceProviderIds: string[];
  expectedUpdatedAt: string;
}>;

const buildEventBookingPayload = (
  references: Awaited<ReturnType<typeof createReferences>>,
  overrides: EventBookingPayloadOverrides = {},
) => {
  return {
    mode: EventBookingMode.PHONE_IN,
    eventStatusId: references.eventStatus.id,
    eventTypeId: references.eventType.id,
    bookingStart: "2026-04-20T10:00:00.000Z",
    bookingEnd: "2026-04-20T12:00:00.000Z",
    muhurat: "2026-04-20T09:30:00.000Z",
    customerName: "  Priya Sharma  ",
    phoneNumber1: "  9876543210  ",
    phoneNumber2: "  9123456780  ",
    phoneNumber3: "  9988776655  ",
    referredBy: "  Family Friend  ",
    serviceProviderIds: [],
    expectedUpdatedAt: "2026-04-19T11:15:00.000Z",
    ...overrides,
  };
};

const createEventBookingRecord = async (
  references: Awaited<ReturnType<typeof createReferences>>,
  overrides: Partial<{
    createdAt: Date;
    mode: EventBookingMode;
    bookingStart: Date;
    bookingEnd: Date;
    muhurat: Date | null;
    customerName: string;
    phoneNumber1: string;
    phoneNumber2: string | null;
    phoneNumber3: string | null;
    referredBy: string | null;
    eventStatusId: string;
    eventTypeId: string;
    serviceProviders: {
      connect: Array<{
        id: string;
      }>;
    };
  }> = {},
) => {
  return prisma.eventBooking.create({
    data: {
      mode: EventBookingMode.PHONE_IN,
      eventStatusId: references.eventStatus.id,
      eventTypeId: references.eventType.id,
      bookingStart: new Date("2026-04-20T10:00:00.000Z"),
      bookingEnd: new Date("2026-04-20T12:00:00.000Z"),
      muhurat: new Date("2026-04-20T09:30:00.000Z"),
      customerName: "Priya Sharma",
      phoneNumber1: "9876543210",
      phoneNumber2: "9123456780",
      phoneNumber3: "9988776655",
      referredBy: "Family Friend",
      serviceProviders: {
        connect: [],
      },
      updatedAt: new Date("2026-04-19T11:15:00.000Z"),
      ...overrides,
    },
  });
};

const listServicesForEventBooking = async (eventBookingId: string) => {
  return prisma.service.findMany({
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
    },
    orderBy: {
      serviceProviderId: "asc",
    },
  });
};

setupIntegrationTestLifecycle();

describe("event booking routes", { skip: !eventBookingTableExists }, () => {
  it("lists event bookings with cursor pagination", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const oldestBooking = await createEventBookingRecord(references, {
      createdAt: new Date("2026-04-01T00:00:00.000Z"),
      customerName: "Oldest Booking",
      phoneNumber1: "9000000001",
    });
    const middleBooking = await createEventBookingRecord(references, {
      createdAt: new Date("2026-04-02T00:00:00.000Z"),
      customerName: "Middle Booking",
      phoneNumber1: "9000000002",
    });
    const newestBooking = await createEventBookingRecord(references, {
      createdAt: new Date("2026-04-03T00:00:00.000Z"),
      customerName: "Newest Booking",
      phoneNumber1: "9000000003",
    });

    const firstPageResponse = await api
      .get("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .query({ limit: "2" });

    assert.equal(firstPageResponse.status, 200);
    assert.deepEqual(
      firstPageResponse.body.eventBookings.map((eventBooking: { id: string }) => eventBooking.id),
      [newestBooking.id, middleBooking.id],
    );
    assert.deepEqual(firstPageResponse.body.pageInfo, {
      limit: 2,
      hasNextPage: true,
      nextCursor: firstPageResponse.body.pageInfo.nextCursor,
    });
    assert.ok(firstPageResponse.body.pageInfo.nextCursor);

    const secondPageResponse = await api
      .get("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .query({
        limit: "2",
        cursor: firstPageResponse.body.pageInfo.nextCursor,
      });

    assert.equal(secondPageResponse.status, 200);
    assert.deepEqual(
      secondPageResponse.body.eventBookings.map((eventBooking: { id: string }) => eventBooking.id),
      [oldestBooking.id],
    );
    assert.deepEqual(secondPageResponse.body.pageInfo, {
      limit: 2,
      hasNextPage: false,
      nextCursor: null,
    });
  });

  it("rejects unauthenticated list requests", async () => {
    const response = await api.get("/event-bookings");

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid or missing access token.");
  });

  it("gets an event booking with discoverable service ids", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const providerOne = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const providerTwo = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const eventBooking = await createEventBookingRecord(references, {
      serviceProviders: {
        connect: [{ id: providerOne.id }, { id: providerTwo.id }],
      },
    });
    const invoiceFile = await prisma.file.create({
      data: {
        gcsPath: `invoices/${crypto.randomUUID()}.pdf`,
        extension: "pdf",
        originalName: "provider-one-invoice.pdf",
        eventBookingId: eventBooking.id,
      },
    });
    const firstService = await prisma.service.create({
      data: {
        serviceProviderId: providerOne.id,
        eventBookingId: eventBooking.id,
        contractedAmount: new Prisma.Decimal("12000.00"),
        customerPaidAmount: new Prisma.Decimal("11800.00"),
        grossCommission: new Prisma.Decimal("1200.00"),
        deduction: new Prisma.Decimal("50.00"),
        commissionPaidAmount: new Prisma.Decimal("1150.00"),
        invoiceFileId: invoiceFile.id,
      },
    });
    const secondService = await prisma.service.create({
      data: {
        serviceProviderId: providerTwo.id,
        eventBookingId: eventBooking.id,
        contractedAmount: null,
        customerPaidAmount: null,
        grossCommission: null,
        deduction: null,
        commissionPaidAmount: null,
      },
    });

    const response = await api
      .get(`/event-bookings/${eventBooking.id}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.equal(response.body.eventBooking.id, eventBooking.id);
    assert.equal("bookingStatusId" in response.body.eventBooking, false);
    assert.deepEqual(response.body.eventBooking.serviceProviderIds, [
      providerOne.id,
      providerTwo.id,
    ].sort());
    assert.deepEqual(response.body.eventBooking.services, [
      {
        id: firstService.id,
        createdAt: firstService.createdAt.toISOString(),
        updatedAt: firstService.updatedAt.toISOString(),
        serviceProviderId: providerOne.id,
        contractedAmount: "12000.00",
        customerPaidAmount: "11800.00",
        grossCommission: "1200.00",
        deduction: "50.00",
        commissionPaidAmount: "1150.00",
        invoiceFileId: invoiceFile.id,
        invoiceFile: {
          id: invoiceFile.id,
          gcsPath: invoiceFile.gcsPath,
          extension: invoiceFile.extension,
          originalName: invoiceFile.originalName,
          eventBookingId: eventBooking.id,
          createdAt: invoiceFile.createdAt.toISOString(),
          updatedAt: invoiceFile.updatedAt.toISOString(),
        },
      },
      {
        id: secondService.id,
        createdAt: secondService.createdAt.toISOString(),
        updatedAt: secondService.updatedAt.toISOString(),
        serviceProviderId: providerTwo.id,
        contractedAmount: null,
        customerPaidAmount: null,
        grossCommission: null,
        deduction: null,
        commissionPaidAmount: null,
        invoiceFileId: null,
        invoiceFile: null,
      },
    ].sort((left, right) => left.serviceProviderId.localeCompare(right.serviceProviderId)));
  });

  it("returns not found when getting an unknown event booking", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .get(`/event-bookings/${crypto.randomUUID()}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Event booking not found.");
  });

  it("filters event bookings by case-insensitive customer name substring", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const matchingBooking = await createEventBookingRecord(references, {
      customerName: "Ananya Rao",
      phoneNumber1: "9100000001",
    });
    await createEventBookingRecord(references, {
      customerName: "Priya Sharma",
      phoneNumber1: "9100000002",
    });

    const response = await api
      .get("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .query({ name: "anya" });

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.eventBookings.map((eventBooking: { id: string }) => eventBooking.id),
      [matchingBooking.id],
    );
  });

  it("filters event bookings by phone number across all phone fields", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const phoneNumber1Match = await createEventBookingRecord(references, {
      customerName: "Primary Phone",
      phoneNumber1: "8000000001",
      phoneNumber2: null,
      phoneNumber3: null,
    });
    const phoneNumber2Match = await createEventBookingRecord(references, {
      customerName: "Secondary Phone",
      phoneNumber1: "8000000002",
      phoneNumber2: "8111111111",
      phoneNumber3: null,
    });
    const phoneNumber3Match = await createEventBookingRecord(references, {
      customerName: "Tertiary Phone",
      phoneNumber1: "8000000003",
      phoneNumber2: null,
      phoneNumber3: "8222222222",
    });
    await createEventBookingRecord(references, {
      customerName: "Different Phone",
      phoneNumber1: "8333333333",
      phoneNumber2: null,
      phoneNumber3: null,
    });

    const phoneNumber1Response = await api
      .get("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .query({ phoneNumber: "+91 80000 00001" });

    assert.equal(phoneNumber1Response.status, 200);
    assert.deepEqual(
      phoneNumber1Response.body.eventBookings.map((eventBooking: { id: string }) => eventBooking.id),
      [phoneNumber1Match.id],
    );

    const phoneNumber2Response = await api
      .get("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .query({ phoneNumber: "0 81111-11111" });

    assert.equal(phoneNumber2Response.status, 200);
    assert.deepEqual(
      phoneNumber2Response.body.eventBookings.map((eventBooking: { id: string }) => eventBooking.id),
      [phoneNumber2Match.id],
    );

    const phoneNumber3Response = await api
      .get("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .query({ phoneNumber: "0091 (82222) 22222" });

    assert.equal(phoneNumber3Response.status, 200);
    assert.deepEqual(
      phoneNumber3Response.body.eventBookings.map((eventBooking: { id: string }) => eventBooking.id),
      [phoneNumber3Match.id],
    );
  });

  it("rejects an invalid event-booking phone filter", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .get("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .query({ phoneNumber: "+1 415 555 0100" });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "phoneNumber must be a valid Indian phone number.");
  });

  it("filters event bookings by overlapping date range", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const insideRange = await createEventBookingRecord(references, {
      createdAt: new Date("2026-04-02T00:00:00.000Z"),
      customerName: "Inside Range",
      phoneNumber1: "7000000001",
      bookingStart: new Date("2026-04-11T10:00:00.000Z"),
      bookingEnd: new Date("2026-04-11T12:00:00.000Z"),
    });
    const overlapsStartBoundary = await createEventBookingRecord(references, {
      createdAt: new Date("2026-04-01T00:00:00.000Z"),
      customerName: "Overlap Start",
      phoneNumber1: "7000000002",
      bookingStart: new Date("2026-04-09T23:00:00.000Z"),
      bookingEnd: new Date("2026-04-10T02:00:00.000Z"),
    });
    const overlapsEndBoundary = await createEventBookingRecord(references, {
      createdAt: new Date("2026-04-03T00:00:00.000Z"),
      customerName: "Overlap End",
      phoneNumber1: "7000000003",
      bookingStart: new Date("2026-04-12T22:00:00.000Z"),
      bookingEnd: new Date("2026-04-13T02:00:00.000Z"),
    });
    const endsAtLegacyStartBoundary = await createEventBookingRecord(references, {
      createdAt: new Date("2026-04-05T00:00:00.000Z"),
      customerName: "Ends At Legacy Start Boundary",
      phoneNumber1: "7000000005",
      bookingStart: new Date("2026-04-09T22:00:00.000Z"),
      bookingEnd: new Date("2026-04-10T00:00:00.000Z"),
    });
    await createEventBookingRecord(references, {
      createdAt: new Date("2026-04-04T00:00:00.000Z"),
      customerName: "Outside Range",
      phoneNumber1: "7000000004",
      bookingStart: new Date("2026-04-14T10:00:00.000Z"),
      bookingEnd: new Date("2026-04-14T12:00:00.000Z"),
    });

    const response = await api
      .get("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .query({
        fromDate: "2026-04-10",
        toDate: "2026-04-12",
      });

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.eventBookings.map((eventBooking: { id: string }) => eventBooking.id),
      [
        endsAtLegacyStartBoundary.id,
        overlapsEndBoundary.id,
        insideRange.id,
        overlapsStartBoundary.id,
      ],
    );
  });

  it("uses explicit half-open ISO instant bounds for a device-local day", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const inside = await createEventBookingRecord(references, {
      customerName: "Inside New York local day",
      phoneNumber1: "7000000010",
      bookingStart: new Date("2026-04-10T04:30:00.000Z"),
      bookingEnd: new Date("2026-04-10T05:30:00.000Z"),
    });
    await createEventBookingRecord(references, {
      customerName: "Ends exactly at local midnight",
      phoneNumber1: "7000000011",
      bookingStart: new Date("2026-04-10T03:00:00.000Z"),
      bookingEnd: new Date("2026-04-10T04:00:00.000Z"),
    });
    await createEventBookingRecord(references, {
      customerName: "Starts exactly at next local midnight",
      phoneNumber1: "7000000012",
      bookingStart: new Date("2026-04-11T04:00:00.000Z"),
      bookingEnd: new Date("2026-04-11T05:00:00.000Z"),
    });

    const response = await api
      .get("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .query({
        fromInstant: "2026-04-10T00:00:00-04:00",
        beforeInstant: "2026-04-11T00:00:00-04:00",
      });

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.eventBookings.map((booking: { id: string }) => booking.id),
      [inside.id],
    );
  });

  it("filters event bookings when only fromDate is supplied", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const matchingBooking = await createEventBookingRecord(references, {
      customerName: "Starts Before But Ends After From Date",
      phoneNumber1: "7100000001",
      bookingStart: new Date("2026-04-09T20:00:00.000Z"),
      bookingEnd: new Date("2026-04-10T03:00:00.000Z"),
    });
    await createEventBookingRecord(references, {
      customerName: "Ends Before From Date",
      phoneNumber1: "7100000002",
      bookingStart: new Date("2026-04-08T10:00:00.000Z"),
      bookingEnd: new Date("2026-04-09T23:59:59.000Z"),
    });

    const response = await api
      .get("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .query({ fromDate: "2026-04-10" });

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.eventBookings.map((eventBooking: { id: string }) => eventBooking.id),
      [matchingBooking.id],
    );
  });

  it("filters event bookings when only toDate is supplied", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const matchingBooking = await createEventBookingRecord(references, {
      customerName: "Starts Before To Date Ends After",
      phoneNumber1: "7200000001",
      bookingStart: new Date("2026-04-12T23:59:59.000Z"),
      bookingEnd: new Date("2026-04-13T03:00:00.000Z"),
    });
    await createEventBookingRecord(references, {
      customerName: "Starts After To Date",
      phoneNumber1: "7200000002",
      bookingStart: new Date("2026-04-13T00:00:00.000Z"),
      bookingEnd: new Date("2026-04-13T02:00:00.000Z"),
    });

    const response = await api
      .get("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .query({ toDate: "2026-04-12" });

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.eventBookings.map((eventBooking: { id: string }) => eventBooking.id),
      [matchingBooking.id],
    );
  });

  it("validates list date filters", async () => {
    const accessToken = await registerAndAuthenticate();

    const invalidFromDateResponse = await api
      .get("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .query({ fromDate: "2026-02-30" });

    assert.equal(invalidFromDateResponse.status, 400);
    assert.equal(
      invalidFromDateResponse.body.error,
      "fromDate must be a valid date in YYYY-MM-DD format.",
    );

    const invalidToDateResponse = await api
      .get("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .query({ toDate: "2026/04/12" });

    assert.equal(invalidToDateResponse.status, 400);
    assert.equal(
      invalidToDateResponse.body.error,
      "toDate must be a valid date in YYYY-MM-DD format.",
    );

    const reversedRangeResponse = await api
      .get("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .query({
        fromDate: "2026-04-13",
        toDate: "2026-04-12",
      });

    assert.equal(reversedRangeResponse.status, 400);
    assert.equal(
      reversedRangeResponse.body.error,
      "fromDate must be less than or equal to toDate.",
    );

    const mixedRangeResponse = await api
      .get("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .query({
        fromInstant: "2026-04-10T00:00:00-04:00",
        toDate: "2026-04-12",
      });

    assert.equal(mixedRangeResponse.status, 400);
    assert.equal(
      mixedRangeResponse.body.error,
      "Use fromInstant/beforeInstant or the legacy fromDate/toDate filters, not both.",
    );
  });

  it("combines list filters with pagination", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const firstMatch = await createEventBookingRecord(references, {
      createdAt: new Date("2026-04-03T00:00:00.000Z"),
      customerName: "Ananya Family Booking 1",
      phoneNumber1: "6000000000",
      bookingStart: new Date("2026-04-11T09:00:00.000Z"),
      bookingEnd: new Date("2026-04-11T10:00:00.000Z"),
    });
    const secondMatch = await createEventBookingRecord(references, {
      createdAt: new Date("2026-04-02T00:00:00.000Z"),
      customerName: "ANANYA Family Booking 2",
      phoneNumber1: "6000000000",
      bookingStart: new Date("2026-04-12T09:00:00.000Z"),
      bookingEnd: new Date("2026-04-12T10:00:00.000Z"),
    });
    await createEventBookingRecord(references, {
      createdAt: new Date("2026-04-01T00:00:00.000Z"),
      customerName: "Ananya Wrong Phone",
      phoneNumber1: "6999999999",
      bookingStart: new Date("2026-04-12T09:00:00.000Z"),
      bookingEnd: new Date("2026-04-12T10:00:00.000Z"),
    });

    const response = await api
      .get("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .query({
        name: "ananya",
        phoneNumber: "6000000000",
        fromDate: "2026-04-11",
        toDate: "2026-04-12",
        limit: "1",
      });

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.eventBookings.map((eventBooking: { id: string }) => eventBooking.id),
      [firstMatch.id],
    );
    assert.equal(response.body.pageInfo.limit, 1);
    assert.equal(response.body.pageInfo.hasNextPage, true);
    assert.ok(response.body.pageInfo.nextCursor);

    const nextPageResponse = await api
      .get("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .query({
        name: "ananya",
        phoneNumber: "6000000000",
        fromDate: "2026-04-11",
        toDate: "2026-04-12",
        limit: "1",
        cursor: response.body.pageInfo.nextCursor,
      });

    assert.equal(nextPageResponse.status, 200);
    assert.deepEqual(
      nextPageResponse.body.eventBookings.map((eventBooking: { id: string }) => eventBooking.id),
      [secondMatch.id],
    );
    assert.equal(nextPageResponse.body.pageInfo.hasNextPage, false);
    assert.equal(nextPageResponse.body.pageInfo.nextCursor, null);
  });

  it("creates an event booking for an authenticated request", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const providerOne = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const providerTwo = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);

    const response = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildEventBookingPayload(references, {
          phoneNumber2: "   ",
          referredBy: "  Cousin  ",
          serviceProviderIds: [
            providerOne.id,
            providerTwo.id,
          ],
        }),
      );

    assert.equal(response.status, 201);
    assert.equal(response.headers["idempotency-replayed"], "false");
    assert.equal(response.body.idempotencyReplay, false);
    assert.equal(response.body.eventBooking.mode, EventBookingMode.PHONE_IN);
    assert.equal(response.body.eventBooking.customerName, "Priya Sharma");
    assert.equal(response.body.eventBooking.phoneNumber1, "9876543210");
    assert.equal(response.body.eventBooking.phoneNumber2, null);
    assert.equal(response.body.eventBooking.referredBy, "Cousin");
    assert.equal("bookingStatusId" in response.body.eventBooking, false);
    assert.equal(
      response.body.eventBooking.bookingStart,
      "2026-04-20T10:00:00.000Z",
    );

    const eventBooking = await prisma.eventBooking.findUnique({
      where: {
        id: response.body.eventBooking.id,
      },
    });

    assert.ok(eventBooking);
    assert.equal(eventBooking.customerName, "Priya Sharma");
    assert.equal(eventBooking.phoneNumber2, null);
    assert.equal(eventBooking.referredBy, "Cousin");

    const storedEventBooking = await prisma.eventBooking.findUnique({
      where: {
        id: response.body.eventBooking.id,
      },
      select: {
        serviceProviders: {
          select: {
            id: true,
          },
          orderBy: {
            id: "asc",
          },
        },
      },
    });

    assert.deepEqual(
      storedEventBooking?.serviceProviders.map((provider) => provider.id),
      [providerOne.id, providerTwo.id].sort(),
    );

    const storedServices = await listServicesForEventBooking(response.body.eventBooking.id);

    assert.deepEqual(
      storedServices.map((service) => service.serviceProviderId),
      [providerOne.id, providerTwo.id].sort(),
    );
    assert.equal(storedServices.every((service) => service.contractedAmount === null), true);
  });

  it("normalizes all event-booking phone fields on create", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();

    const response = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildEventBookingPayload(references, {
        phoneNumber1: "+91 98765-43210",
        phoneNumber2: "0 (91234) 56780",
        phoneNumber3: "0091 99887 76655",
      }));

    assert.equal(response.status, 201);
    assert.equal(response.body.eventBooking.phoneNumber1, "9876543210");
    assert.equal(response.body.eventBooking.phoneNumber2, "9123456780");
    assert.equal(response.body.eventBooking.phoneNumber3, "9988776655");

    const storedEventBooking = await prisma.eventBooking.findUnique({
      where: {
        id: response.body.eventBooking.id,
      },
    });

    assert.ok(storedEventBooking);
    assert.equal(storedEventBooking.phoneNumber1, "9876543210");
    assert.equal(storedEventBooking.phoneNumber2, "9123456780");
    assert.equal(storedEventBooking.phoneNumber3, "9988776655");
  });

  it("rejects invalid event-booking phone fields on create", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();

    const response = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildEventBookingPayload(references, {
        phoneNumber1: "12345",
      }));

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "phoneNumber1 must be a valid Indian phone number.");
    assert.equal(await prisma.eventBooking.count(), 0);
  });

  it("reports a provider deleted between create preflight and nested connect", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const provider = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const responses: Array<Promise<{ status: number; body: { error?: string } }>> = [];

    await prisma.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
        SELECT pg_backend_pid()::int AS "pid"
      `;
      assert.notEqual(pid, undefined);
      await tx.$queryRaw`
        SELECT "id" FROM "ServiceProvider" WHERE "id" = ${provider.id} FOR UPDATE
      `;

      responses.push(
        api.post("/event-bookings")
          .set("Authorization", `Bearer ${accessToken}`)
          .send(buildEventBookingPayload(references, { serviceProviderIds: [provider.id] }))
          .then((response) => response),
      );
      await waitForBlockedByBackendPid(pid!);
      await tx.serviceProvider.delete({ where: { id: provider.id } });
    });

    const response = await responses[0];
    assert.notEqual(response, undefined);
    assert.equal(response!.status, 404);
    assert.equal(response!.body.error, "Service provider not found.");
    assert.equal(await prisma.eventBooking.count(), 0);
  });

  it("replays the original event booking for an identical idempotency key and normalized payload", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const providerOne = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const providerTwo = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const idempotencyKey = crypto.randomUUID();

    const firstResponse = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send(buildEventBookingPayload(references, {
        phoneNumber2: "   ",
        serviceProviderIds: [providerOne.id, providerTwo.id],
      }));

    const replayResponse = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send(buildEventBookingPayload(references, {
        customerName: "Priya Sharma",
        phoneNumber1: "9876543210",
        phoneNumber2: null,
        phoneNumber3: "9988776655",
        referredBy: "Family Friend",
        serviceProviderIds: [providerTwo.id, providerOne.id],
      }));

    assert.equal(firstResponse.status, 201);
    assert.equal(firstResponse.headers["idempotency-replayed"], "false");
    assert.equal(firstResponse.body.idempotencyReplay, false);
    assert.equal(replayResponse.status, 201);
    assert.equal(replayResponse.headers["idempotency-replayed"], "true");
    assert.equal(replayResponse.body.idempotencyReplay, true);
    assert.equal(replayResponse.body.eventBooking.id, firstResponse.body.eventBooking.id);
    assert.equal(await prisma.eventBooking.count(), 1);
    assert.equal(await prisma.eventBookingCreationRequest.count(), 1);
    assert.equal(await prisma.service.count(), 2);
  });

  it("replays the immutable creation response after the booking is updated and deleted", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const idempotencyKey = crypto.randomUUID();
    const originalPayload = buildEventBookingPayload(references, {
      serviceProviderIds: [],
    });

    const created = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send(originalPayload);
    assert.equal(created.status, 201);
    const originalResponse = created.body.eventBooking;
    const eventBookingId = originalResponse.id as string;

    const updated = await api
      .put(`/event-bookings/${eventBookingId}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        ...originalPayload,
        customerName: "Updated Customer",
        replaceServiceProviders: true,
        expectedUpdatedAt: originalResponse.updatedAt,
      });
    const replayAfterUpdate = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send(originalPayload);

    assert.equal(updated.status, 200);
    assert.equal(replayAfterUpdate.status, 201);
    assert.equal(replayAfterUpdate.body.idempotencyReplay, true);
    assert.deepEqual(replayAfterUpdate.body.eventBooking, originalResponse);

    const deleted = await api
      .delete(`/event-bookings/${eventBookingId}`)
      .set("Authorization", `Bearer ${accessToken}`);
    const replayAfterDelete = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send(originalPayload);

    assert.equal(deleted.status, 204);
    assert.equal(replayAfterDelete.status, 201);
    assert.equal(replayAfterDelete.body.idempotencyReplay, true);
    assert.deepEqual(replayAfterDelete.body.eventBooking, originalResponse);
    assert.equal(await prisma.eventBooking.findUnique({ where: { id: eventBookingId } }), null);
    const request = await prisma.eventBookingCreationRequest.findUniqueOrThrow({
      where: { idempotencyKey },
    });
    assert.equal(request.eventBookingId, null);
  });

  it("rejects reuse of an idempotency key with a different event-booking payload", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const idempotencyKey = crypto.randomUUID();
    const originalPayload = buildEventBookingPayload(references);

    const firstResponse = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send(originalPayload);
    const conflictResponse = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send({
        ...originalPayload,
        customerName: "A Different Customer",
      });

    assert.equal(firstResponse.status, 201);
    assert.equal(conflictResponse.status, 409);
    assert.equal(
      conflictResponse.body.error,
      "Idempotency-Key has already been used with a different event booking payload.",
    );
    assert.equal(await prisma.eventBooking.count(), 1);
    assert.equal(await prisma.eventBookingCreationRequest.count(), 1);
  });

  it("creates only one event booking for concurrent requests with the same key and payload", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const provider = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const idempotencyKey = crypto.randomUUID();
    const payload = buildEventBookingPayload(references, {
      serviceProviderIds: [provider.id],
    });

    const responses = await Promise.all(
      Array.from({ length: 6 }, () => api
        .post("/event-bookings")
        .set("Authorization", `Bearer ${accessToken}`)
        .set("Idempotency-Key", idempotencyKey)
        .send(payload)),
    );

    assert.equal(responses.every((response) => response.status === 201), true);
    assert.equal(
      new Set(responses.map((response) => response.body.eventBooking.id)).size,
      1,
    );
    assert.equal(
      responses.filter((response) => response.body.idempotencyReplay === false).length,
      1,
    );
    assert.equal(
      responses.filter((response) => response.body.idempotencyReplay === true).length,
      5,
    );
    assert.equal(await prisma.eventBooking.count(), 1);
    assert.equal(await prisma.eventBookingCreationRequest.count(), 1);
    assert.equal(await prisma.service.count(), 1);
  });

  it("validates the idempotency key header", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();

    const invalidCharacterResponse = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", "invalid/key")
      .send(buildEventBookingPayload(references));
    const tooLongResponse = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", "a".repeat(256))
      .send(buildEventBookingPayload(references));

    assert.equal(invalidCharacterResponse.status, 400);
    assert.equal(
      invalidCharacterResponse.body.error,
      "Idempotency-Key may contain only letters, numbers, period, underscore, colon, and hyphen.",
    );
    assert.equal(tooLongResponse.status, 400);
    assert.equal(
      tooLongResponse.body.error,
      "Idempotency-Key must be between 1 and 255 characters.",
    );
    assert.equal(await prisma.eventBooking.count(), 0);
  });

  it("creates an event booking with no providers when serviceProviderIds is omitted", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const payload = buildEventBookingPayload(references);

    delete payload.serviceProviderIds;

    const response = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(payload);

    assert.equal(response.status, 201);

    const storedEventBooking = await prisma.eventBooking.findUnique({
      where: {
        id: response.body.eventBooking.id,
      },
      select: {
        serviceProviders: {
          select: {
            id: true,
          },
        },
      },
    });

    assert.deepEqual(storedEventBooking?.serviceProviders, []);

    const storedServices = await listServicesForEventBooking(response.body.eventBooking.id);

    assert.deepEqual(storedServices, []);
  });

  it("deduplicates service provider ids on create", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const provider = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);

    const response = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildEventBookingPayload(references, {
          serviceProviderIds: [provider.id, provider.id, `  ${provider.id}  `],
        }),
      );

    assert.equal(response.status, 201);

    const storedEventBooking = await prisma.eventBooking.findUnique({
      where: {
        id: response.body.eventBooking.id,
      },
      select: {
        serviceProviders: {
          select: {
            id: true,
          },
        },
      },
    });

    assert.deepEqual(storedEventBooking?.serviceProviders.map((item) => item.id), [provider.id]);

    const storedServices = await listServicesForEventBooking(response.body.eventBooking.id);

    assert.deepEqual(storedServices.map((service) => service.serviceProviderId), [provider.id]);
  });

  it("rejects unauthenticated create requests", async () => {
    const references = await createReferences();

    const response = await api
      .post("/event-bookings")
      .send(buildEventBookingPayload(references));

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid or missing access token.");
  });

  it("rejects invalid booking mode values", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();

    const response = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildEventBookingPayload(references, {
          mode: "ONLINE" as EventBookingMode,
        }),
      );

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "mode must be one of PHONE_IN, PHONE_OUT, WALK_IN.");
  });

  it("rejects invalid datetime values", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();

    const response = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildEventBookingPayload(references, {
          bookingStart: "not-a-datetime",
        }),
      );

    assert.equal(response.status, 400);
    assert.equal(
      response.body.error,
      "bookingStart must be a valid ISO-8601 datetime string.",
    );
  });

  it("rejects a booking whose end is not after its start", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();

    const response = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildEventBookingPayload(references, {
        bookingStart: "2026-04-20T12:00:00.000Z",
        bookingEnd: "2026-04-20T12:00:00.000Z",
      }));

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "bookingEnd must be after bookingStart.");
    await assert.rejects(
      prisma.eventBooking.create({
        data: {
          mode: EventBookingMode.PHONE_IN,
          eventStatusId: references.eventStatus.id,
          eventTypeId: references.eventType.id,
          bookingStart: new Date("2026-04-20T12:00:00.000Z"),
          bookingEnd: new Date("2026-04-20T11:00:00.000Z"),
          customerName: "Invalid direct write",
          phoneNumber1: "9876543210",
        },
      }),
    );
  });

  it("rejects missing required fields on create", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const payload = buildEventBookingPayload(references);

    delete payload.customerName;

    const response = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(payload);

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "customerName must be a string.");
  });

  it("returns not found when event status does not exist on create", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();

    const response = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildEventBookingPayload(references, {
          eventStatusId: "missing-event-status",
        }),
      );

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Event status not found.");
  });

  it("returns not found when event type does not exist on create", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();

    const response = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildEventBookingPayload(references, {
          eventTypeId: "missing-event-type",
        }),
      );

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Event type not found.");
  });

  it("returns not found when a service provider does not exist on create", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();

    const response = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildEventBookingPayload(references, {
          serviceProviderIds: ["missing-service-provider"],
        }),
      );

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Service provider not found.");
  });

  it("normalizes all event-booking phone fields on update", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const existingEventBooking = await createEventBookingRecord(references);

    const response = await api
      .put(`/event-bookings/${existingEventBooking.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildEventBookingPayload(references, {
        phoneNumber1: "+91 90000 00001",
        phoneNumber2: "0 91111-11111",
        phoneNumber3: "0091 (92222) 22222",
        expectedUpdatedAt: existingEventBooking.updatedAt.toISOString(),
      }));

    assert.equal(response.status, 200);
    assert.equal(response.body.eventBooking.phoneNumber1, "9000000001");
    assert.equal(response.body.eventBooking.phoneNumber2, "9111111111");
    assert.equal(response.body.eventBooking.phoneNumber3, "9222222222");

    const storedEventBooking = await prisma.eventBooking.findUnique({
      where: {
        id: existingEventBooking.id,
      },
    });

    assert.ok(storedEventBooking);
    assert.equal(storedEventBooking.phoneNumber1, "9000000001");
    assert.equal(storedEventBooking.phoneNumber2, "9111111111");
    assert.equal(storedEventBooking.phoneNumber3, "9222222222");
  });

  it("updates an event booking without implicitly deleting an existing populated service", async () => {
    const accessToken = await registerAndAuthenticate();
    const originalReferences = await createReferences();
    const replacementReferences = await createReferences();
    const originalProvider = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const replacementProviderOne = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const replacementProviderTwo = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const existingEventBooking = await createEventBookingRecord(originalReferences);
    const bookingWithProvider = await prisma.eventBooking.update({
      where: {
        id: existingEventBooking.id,
      },
      data: {
        serviceProviders: {
          connect: [{ id: originalProvider.id }],
        },
      },
    });
    await prisma.service.create({
      data: {
        serviceProviderId: originalProvider.id,
        eventBookingId: existingEventBooking.id,
        contractedAmount: new Prisma.Decimal("5000.00"),
        customerPaidAmount: new Prisma.Decimal("4900.00"),
        grossCommission: new Prisma.Decimal("500.00"),
        deduction: new Prisma.Decimal("25.00"),
        commissionPaidAmount: new Prisma.Decimal("475.00"),
      },
    });

    const response = await api
      .put(`/event-bookings/${existingEventBooking.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildEventBookingPayload(replacementReferences, {
          mode: EventBookingMode.WALK_IN,
          muhurat: null,
          customerName: "  Ananya Rao  ",
          phoneNumber2: null,
          phoneNumber3: "   ",
          referredBy: null,
          serviceProviderIds: [replacementProviderOne.id, replacementProviderTwo.id],
          expectedUpdatedAt: bookingWithProvider.updatedAt.toISOString(),
        }),
      );

    assert.equal(response.status, 200);
    assert.equal(response.body.eventBooking.mode, EventBookingMode.WALK_IN);
    assert.equal(response.body.eventBooking.customerName, "Ananya Rao");
    assert.equal(response.body.eventBooking.muhurat, null);
    assert.equal(response.body.eventBooking.phoneNumber2, null);
    assert.equal(response.body.eventBooking.phoneNumber3, null);
    assert.equal(response.body.eventBooking.referredBy, null);
    assert.equal("bookingStatusId" in response.body.eventBooking, false);
    assert.equal(
      response.body.eventBooking.eventTypeId,
      replacementReferences.eventType.id,
    );

    const updatedEventBooking = await prisma.eventBooking.findUnique({
      where: {
        id: existingEventBooking.id,
      },
    });

    assert.ok(updatedEventBooking);
    assert.equal(updatedEventBooking.mode, EventBookingMode.WALK_IN);
    assert.equal(updatedEventBooking.customerName, "Ananya Rao");
    assert.equal(updatedEventBooking.muhurat, null);
    assert.equal(updatedEventBooking.phoneNumber2, null);
    assert.equal(updatedEventBooking.phoneNumber3, null);
    assert.equal(updatedEventBooking.referredBy, null);
    assert.equal(updatedEventBooking.eventTypeId, replacementReferences.eventType.id);

    const storedEventBooking = await prisma.eventBooking.findUnique({
      where: {
        id: existingEventBooking.id,
      },
      select: {
        serviceProviders: {
          select: {
            id: true,
          },
          orderBy: {
            id: "asc",
          },
        },
      },
    });

    assert.deepEqual(
      storedEventBooking?.serviceProviders.map((provider) => provider.id),
      [originalProvider.id, replacementProviderOne.id, replacementProviderTwo.id].sort(),
    );
    assert.equal(
      storedEventBooking?.serviceProviders.some((provider) => provider.id === originalProvider.id),
      true,
    );

    const storedServices = await listServicesForEventBooking(existingEventBooking.id);

    assert.deepEqual(
      storedServices.map((service) => service.serviceProviderId),
      [originalProvider.id, replacementProviderOne.id, replacementProviderTwo.id].sort(),
    );
    const originalService = storedServices.find((service) => service.serviceProviderId === originalProvider.id);
    assert.equal(originalService?.contractedAmount?.toFixed(2), "5000.00");
    assert.equal(originalService?.customerPaidAmount?.toFixed(2), "4900.00");
    assert.equal(storedServices.filter((service) => service.contractedAmount === null).length, 2);

    const destructiveAttempt = await api
      .put(`/event-bookings/${existingEventBooking.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        ...buildEventBookingPayload(replacementReferences, {
          serviceProviderIds: [replacementProviderOne.id, replacementProviderTwo.id],
        }),
        replaceServiceProviders: true,
        expectedUpdatedAt: response.body.eventBooking.updatedAt,
      });
    assert.equal(destructiveAttempt.status, 409);
    assert.equal(
      destructiveAttempt.body.error,
      "Cannot remove a service provider whose service contains financial data or payments.",
    );
  });

  it("reports a provider deleted between update preflight and nested connect", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const booking = await createEventBookingRecord(references);
    const provider = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const responses: Array<Promise<{ status: number; body: { error?: string } }>> = [];

    await prisma.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
        SELECT pg_backend_pid()::int AS "pid"
      `;
      assert.notEqual(pid, undefined);
      await tx.$queryRaw`
        SELECT "id" FROM "ServiceProvider" WHERE "id" = ${provider.id} FOR UPDATE
      `;

      responses.push(
        api.put(`/event-bookings/${booking.id}`)
          .set("Authorization", `Bearer ${accessToken}`)
          .send(buildEventBookingPayload(references, { serviceProviderIds: [provider.id] }))
          .then((response) => response),
      );
      await waitForBlockedByBackendPid(pid!);
      await tx.serviceProvider.delete({ where: { id: provider.id } });
    });

    const response = await responses[0];
    assert.notEqual(response, undefined);
    assert.equal(response!.status, 404);
    assert.equal(response!.body.error, "Service provider not found.");
    assert.notEqual(
      await prisma.eventBooking.findUnique({ where: { id: booking.id } }),
      null,
    );
  });

  it("preserves existing service amounts for retained providers on update", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const provider = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const existingEventBooking = await createEventBookingRecord(references, {
      serviceProviders: {
        connect: [{ id: provider.id }],
      },
    });
    const existingService = await prisma.service.create({
      data: {
        serviceProviderId: provider.id,
        eventBookingId: existingEventBooking.id,
        contractedAmount: new Prisma.Decimal("12000.00"),
        customerPaidAmount: new Prisma.Decimal("11800.00"),
        grossCommission: new Prisma.Decimal("1200.00"),
        deduction: new Prisma.Decimal("50.00"),
        commissionPaidAmount: new Prisma.Decimal("1150.00"),
      },
    });

    const response = await api
      .put(`/event-bookings/${existingEventBooking.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildEventBookingPayload(references, {
          customerName: "Updated Customer",
          serviceProviderIds: [provider.id],
        }),
      );

    assert.equal(response.status, 200);

    const storedServices = await listServicesForEventBooking(existingEventBooking.id);

    assert.equal(storedServices.length, 1);
    assert.equal(storedServices[0]?.id, existingService.id);
    assert.equal(storedServices[0]?.serviceProviderId, provider.id);
    assert.equal(storedServices[0]?.contractedAmount?.toString(), "12000");
    assert.equal(storedServices[0]?.customerPaidAmount?.toString(), "11800");
    assert.equal(storedServices[0]?.grossCommission?.toString(), "1200");
    assert.equal(storedServices[0]?.deduction?.toString(), "50");
    assert.equal(storedServices[0]?.commissionPaidAmount?.toString(), "1150");
  });

  it("preserves both providers across concurrent additive updates", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const providerOne = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const providerTwo = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const existingEventBooking = await createEventBookingRecord(references);

    const [firstResponse, secondResponse] = await Promise.all([
      api
        .put(`/event-bookings/${existingEventBooking.id}`)
        .set("Authorization", `Bearer ${accessToken}`)
        .send(buildEventBookingPayload(references, { serviceProviderIds: [providerOne.id] })),
      api
        .put(`/event-bookings/${existingEventBooking.id}`)
        .set("Authorization", `Bearer ${accessToken}`)
        .send(buildEventBookingPayload(references, { serviceProviderIds: [providerTwo.id] })),
    ]);

    assert.deepEqual(
      [firstResponse.status, secondResponse.status].sort((left, right) => left - right),
      [200, 409],
    );
    const staleResponse = firstResponse.status === 409 ? firstResponse : secondResponse;
    assert.equal(staleResponse.body.error, "Event booking changed. Reload and retry.");

    const storedEventBooking = await prisma.eventBooking.findUniqueOrThrow({
      where: { id: existingEventBooking.id },
      select: {
        serviceProviders: { select: { id: true }, orderBy: { id: "asc" } },
        services: { select: { serviceProviderId: true }, orderBy: { serviceProviderId: "asc" } },
      },
    });
    assert.equal(storedEventBooking.serviceProviders.length, 1);
    assert.equal(storedEventBooking.services.length, 1);
    assert.equal(
      storedEventBooking.services[0]?.serviceProviderId,
      storedEventBooking.serviceProviders[0]?.id,
    );
  });

  it("does not remove a provider when a payment commits concurrently", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const provider = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const existingEventBooking = await createEventBookingRecord(references, {
      serviceProviders: { connect: [{ id: provider.id }] },
    });
    const service = await prisma.service.create({
      data: {
        serviceProviderId: provider.id,
        eventBookingId: existingEventBooking.id,
      },
    });

    let signalPaymentInserted!: () => void;
    const paymentInserted = new Promise<void>((resolve) => {
      signalPaymentInserted = resolve;
    });
    let releasePayment!: () => void;
    const paymentCanCommit = new Promise<void>((resolve) => {
      releasePayment = resolve;
    });

    const paymentWrite = prisma.$transaction(async (tx) => {
      await tx.payment.create({
        data: {
          mode: "CASH",
          purpose: "LEGACY_UNCLASSIFIED",
          amount: new Prisma.Decimal("100.00"),
          date: new Date("2026-04-20T00:00:00.000Z"),
          serviceId: service.id,
        },
      });
      signalPaymentInserted();
      await paymentCanCommit;
    });
    await paymentInserted;

    const replacementResponsePromise = api
      .put(`/event-bookings/${existingEventBooking.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        ...buildEventBookingPayload(references, { serviceProviderIds: [] }),
        replaceServiceProviders: true,
      })
      .then((response) => response);

    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    releasePayment();
    await paymentWrite;
    const replacementResponse = await replacementResponsePromise;

    assert.equal(replacementResponse.status, 409);
    assert.equal(
      replacementResponse.body.error,
      "Cannot remove a service provider whose service contains financial data or payments.",
    );
    assert.ok(await prisma.service.findUnique({ where: { id: service.id } }));
    assert.equal(await prisma.payment.count({ where: { serviceId: service.id } }), 1);
  });

  it("allows replacing a provider whose only financial values are zero and has no payments", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const provider = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const existingEventBooking = await createEventBookingRecord(references, {
      serviceProviders: { connect: [{ id: provider.id }] },
    });
    const service = await prisma.service.create({
      data: {
        serviceProviderId: provider.id,
        eventBookingId: existingEventBooking.id,
        contractedAmount: new Prisma.Decimal("0.00"),
        customerPaidAmount: new Prisma.Decimal("0.00"),
        grossCommission: new Prisma.Decimal("0.00"),
        deduction: new Prisma.Decimal("0.00"),
        commissionPaidAmount: new Prisma.Decimal("0.00"),
      },
    });

    const response = await api
      .put(`/event-bookings/${existingEventBooking.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        ...buildEventBookingPayload(references, { serviceProviderIds: [] }),
        replaceServiceProviders: true,
      });

    assert.equal(response.status, 200);
    assert.equal(await prisma.service.findUnique({ where: { id: service.id } }), null);
  });

  it("requires serviceProviderIds on update", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const provider = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const existingEventBooking = await createEventBookingRecord(references, {
      serviceProviders: {
        connect: [{ id: provider.id }],
      },
    });
    await prisma.service.create({
      data: {
        serviceProviderId: provider.id,
        eventBookingId: existingEventBooking.id,
      },
    });
    const payload = buildEventBookingPayload(references);

    delete payload.serviceProviderIds;

    const response = await api
      .put(`/event-bookings/${existingEventBooking.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(payload);

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "serviceProviderIds is required.");

    const storedEventBooking = await prisma.eventBooking.findUnique({
      where: {
        id: existingEventBooking.id,
      },
      select: {
        serviceProviders: {
          select: {
            id: true,
          },
        },
      },
    });

    assert.deepEqual(storedEventBooking?.serviceProviders.map((item) => item.id), [provider.id]);

    const storedServices = await listServicesForEventBooking(existingEventBooking.id);

    assert.equal(storedServices.length, 1);
    assert.equal(storedServices[0]?.serviceProviderId, provider.id);
  });

  it("requires expectedUpdatedAt on update", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const existingEventBooking = await createEventBookingRecord(references);
    const payload = buildEventBookingPayload(references);
    delete payload.expectedUpdatedAt;

    const response = await api
      .put(`/event-bookings/${existingEventBooking.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(payload);

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "expectedUpdatedAt must be a string.");
  });

  it("adds service providers through the additive versioned endpoint", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const existingEventBooking = await createEventBookingRecord(references);
    const providerOne = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const providerTwo = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);

    const response = await api
      .patch(`/event-bookings/${existingEventBooking.id}/service-providers`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        serviceProviderIdsToAdd: [providerTwo.id, providerOne.id, providerOne.id],
        expectedUpdatedAt: existingEventBooking.updatedAt.toISOString(),
      });

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.eventBooking.serviceProviderIds,
      [providerOne.id, providerTwo.id].sort(),
    );
    assert.deepEqual(
      response.body.eventBooking.services.map(
        (service: { serviceProviderId: string }) => service.serviceProviderId,
      ),
      [providerOne.id, providerTwo.id].sort(),
    );
    assert.ok(
      response.body.eventBooking.services.every(
        (service: { createdAt?: string; updatedAt?: string; invoiceFileId?: string | null }) =>
          typeof service.createdAt === "string" &&
          typeof service.updatedAt === "string" &&
          service.invoiceFileId === null,
      ),
    );

    const stale = await api
      .patch(`/event-bookings/${existingEventBooking.id}/service-providers`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        serviceProviderIdsToAdd: [providerOne.id],
        expectedUpdatedAt: existingEventBooking.updatedAt.toISOString(),
      });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, "Event booking changed. Reload and retry.");

    const invalid = await api
      .patch(`/event-bookings/${existingEventBooking.id}/service-providers`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        serviceProviderIdsToAdd: "not-an-array",
        expectedUpdatedAt: response.body.eventBooking.updatedAt,
      });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, "serviceProviderIdsToAdd must be an array.");
  });

  it("rejects unauthenticated update requests", async () => {
    const references = await createReferences();
    const existingEventBooking = await createEventBookingRecord(references);

    const response = await api
      .put(`/event-bookings/${existingEventBooking.id}`)
      .send(buildEventBookingPayload(references));

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid or missing access token.");
  });

  it("requires all required fields on update", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const existingEventBooking = await createEventBookingRecord(references);
    const payload = buildEventBookingPayload(references);

    delete payload.bookingEnd;

    const response = await api
      .put(`/event-bookings/${existingEventBooking.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(payload);

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "bookingEnd must be a string.");
  });

  it("returns not found when updating an unknown event booking", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();

    const response = await api
      .put("/event-bookings/missing-event-booking")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(buildEventBookingPayload(references));

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Event booking not found.");
  });

  it("returns not found when update references a missing related record", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const existingEventBooking = await createEventBookingRecord(references);

    const response = await api
      .put(`/event-bookings/${existingEventBooking.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(
        buildEventBookingPayload(references, {
          eventTypeId: "missing-event-type",
        }),
      );

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Event type not found.");
  });

  it("deletes an event booking by id", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const provider = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const existingEventBooking = await createEventBookingRecord(references, {
      serviceProviders: {
        connect: [{ id: provider.id }],
      },
    });
    const service = await prisma.service.create({
      data: {
        serviceProviderId: provider.id,
        eventBookingId: existingEventBooking.id,
      },
    });

    const response = await api
      .delete(`/event-bookings/${existingEventBooking.id}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 204);

    const eventBooking = await prisma.eventBooking.findUnique({
      where: {
        id: existingEventBooking.id,
      },
    });

    assert.equal(eventBooking, null);

    const linkedService = await prisma.service.findUnique({
      where: {
        id: service.id,
      },
    });

    assert.equal(linkedService, null);
  });

  it("rejects unauthenticated delete requests", async () => {
    const references = await createReferences();
    const existingEventBooking = await createEventBookingRecord(references);

    const response = await api.delete(`/event-bookings/${existingEventBooking.id}`);

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid or missing access token.");
  });

  it("rejects deleting an event booking with service financial data", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const provider = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const existingEventBooking = await createEventBookingRecord(references, {
      serviceProviders: { connect: [{ id: provider.id }] },
    });
    const service = await prisma.service.create({
      data: {
        serviceProviderId: provider.id,
        eventBookingId: existingEventBooking.id,
        contractedAmount: new Prisma.Decimal("100.00"),
      },
    });

    const response = await api
      .delete(`/event-bookings/${existingEventBooking.id}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 409);
    assert.equal(
      response.body.error,
      "Cannot delete event booking while its services contain financial data or payments.",
    );
    assert.ok(await prisma.eventBooking.findUnique({ where: { id: existingEventBooking.id } }));
    assert.ok(await prisma.service.findUnique({ where: { id: service.id } }));
  });

  it("prevents provider removal and event deletion while a service invoice exists", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const provider = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const existingEventBooking = await createEventBookingRecord(references, {
      serviceProviders: { connect: [{ id: provider.id }] },
    });
    const invoiceFile = await prisma.file.create({
      data: {
        gcsPath: `invoices/${crypto.randomUUID()}.pdf`,
        extension: "pdf",
        originalName: "protected-invoice.pdf",
        eventBookingId: existingEventBooking.id,
      },
    });
    const service = await prisma.service.create({
      data: {
        serviceProviderId: provider.id,
        eventBookingId: existingEventBooking.id,
        invoiceFileId: invoiceFile.id,
      },
    });

    const removeProvider = await api
      .put(`/event-bookings/${existingEventBooking.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        ...buildEventBookingPayload(references, {
          serviceProviderIds: [],
          expectedUpdatedAt: existingEventBooking.updatedAt.toISOString(),
        }),
        replaceServiceProviders: true,
      });
    assert.equal(removeProvider.status, 409);
    assert.equal(
      removeProvider.body.error,
      "Cannot remove a service provider whose service contains financial data or payments.",
    );

    const deleteBooking = await api
      .delete(`/event-bookings/${existingEventBooking.id}`)
      .set("Authorization", `Bearer ${accessToken}`);
    assert.equal(deleteBooking.status, 409);
    assert.equal(
      deleteBooking.body.error,
      "Cannot delete event booking while its services contain financial data or payments.",
    );
    assert.ok(await prisma.eventBooking.findUnique({ where: { id: existingEventBooking.id } }));
    assert.ok(await prisma.service.findUnique({ where: { id: service.id } }));
    assert.ok(await prisma.file.findUnique({ where: { id: invoiceFile.id } }));
  });

  it("returns not found when deleting an unknown event booking", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .delete("/event-bookings/missing-event-booking")
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Event booking not found.");
  });
});
