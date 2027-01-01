import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Prisma, type EventStatusType, type PaymentKind } from "../src/generated/prisma/client.js";
import { EventBookingMode } from "../src/generated/prisma/enums.js";
import { prisma } from "../src/lib/prisma.js";
import {
  api,
  bookable,
  registerAndAuthenticate,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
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

const createEventStatus = (type: EventStatusType, enabled = true) =>
  prisma.eventStatus.create({ data: { name: `Event Status ${crypto.randomUUID()}`, type, enabled } });

const createEventType = (enabled = true) =>
  prisma.eventType.create({ data: { name: `Event Type ${crypto.randomUUID()}`, enabled } });

const createReferences = async (statusType: EventStatusType = "PURSUIT") => {
  const eventStatus = await createEventStatus(statusType);
  const eventType = await createEventType();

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
  eventStatusId: string | null;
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
}>;

const buildEventBookingPayload = (
  references: Awaited<ReturnType<typeof createReferences>>,
  overrides: EventBookingPayloadOverrides = {},
): EventBookingPayloadOverrides => {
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

const disabledStatusMessage = "This event status is disabled. Choose another.";
const disabledTypeMessage = "This event type is disabled. Choose another.";
const lockStatuses = 'SELECT "id", "type", "enabled" FROM "EventStatus"';
const lockType = 'SELECT "enabled" FROM "EventType"';
const lockEvent = 'SELECT "eventStatusId", "eventTypeId" FROM "EventBooking"';
const lockServices = 'SELECT "id", "customerPaidAmount"';

const createEvent = async (accessToken: string, payload: EventBookingPayloadOverrides) =>
  api.post("/event-bookings").set("Authorization", `Bearer ${accessToken}`).send(payload);

const updateEvent = async (accessToken: string, id: string, payload: EventBookingPayloadOverrides) =>
  api.put(`/event-bookings/${id}`).set("Authorization", `Bearer ${accessToken}`).send(payload);

const changeStatus = async (accessToken: string, id: string, eventStatusId: string) =>
  api.patch(`/event-bookings/${id}/status`).set("Authorization", `Bearer ${accessToken}`).send({ eventStatusId });

const readEvent = (id: string) =>
  prisma.eventBooking.findUniqueOrThrow({
    where: { id },
    include: {
      serviceProviders: { orderBy: { id: "asc" } },
      services: { orderBy: { id: "asc" }, include: { payments: { orderBy: { id: "asc" } } } },
    },
  });

const assertRefused = (response: Awaited<ReturnType<typeof updateEvent>>, status: number, error: string) => {
  assert.equal(response.status, status, `${error} ${response.text}`);
  assert.deepEqual(response.body, { error });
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
    const firstService = await prisma.service.create({
      data: {
        serviceProviderId: providerOne.id,
        eventBookingId: eventBooking.id,
        contractedAmount: new Prisma.Decimal("12000.00"),
        customerPaidAmount: new Prisma.Decimal("11800.00"),
        grossCommission: new Prisma.Decimal("1200.00"),
        deduction: new Prisma.Decimal("50.00"),
        commissionPaidAmount: new Prisma.Decimal("1150.00"),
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
        serviceProviderId: providerOne.id,
        contractedAmount: "12000.00",
        customerPaidAmount: "11800.00",
        grossCommission: "1200.00",
        deduction: "50.00",
        commissionPaidAmount: "1150.00",
      },
      {
        id: secondService.id,
        serviceProviderId: providerTwo.id,
        contractedAmount: null,
        customerPaidAmount: null,
        grossCommission: null,
        deduction: null,
        commissionPaidAmount: null,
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
      .query({ phoneNumber: " 8000000001 " });

    assert.equal(phoneNumber1Response.status, 200);
    assert.deepEqual(
      phoneNumber1Response.body.eventBookings.map((eventBooking: { id: string }) => eventBooking.id),
      [phoneNumber1Match.id],
    );

    const phoneNumber2Response = await api
      .get("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .query({ phoneNumber: "8111111111" });

    assert.equal(phoneNumber2Response.status, 200);
    assert.deepEqual(
      phoneNumber2Response.body.eventBookings.map((eventBooking: { id: string }) => eventBooking.id),
      [phoneNumber2Match.id],
    );

    const phoneNumber3Response = await api
      .get("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .query({ phoneNumber: "8222222222" });

    assert.equal(phoneNumber3Response.status, 200);
    assert.deepEqual(
      phoneNumber3Response.body.eventBookings.map((eventBooking: { id: string }) => eventBooking.id),
      [phoneNumber3Match.id],
    );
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
      bookingStart: new Date("2026-04-09T23:00:00.000+05:30"),
      bookingEnd: new Date("2026-04-10T02:00:00.000+05:30"),
    });
    const overlapsEndBoundary = await createEventBookingRecord(references, {
      createdAt: new Date("2026-04-03T00:00:00.000Z"),
      customerName: "Overlap End",
      phoneNumber1: "7000000003",
      bookingStart: new Date("2026-04-12T22:00:00.000+05:30"),
      bookingEnd: new Date("2026-04-13T02:00:00.000+05:30"),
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
      [overlapsEndBoundary.id, insideRange.id, overlapsStartBoundary.id],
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
      bookingEnd: new Date("2026-04-09T23:59:59.000+05:30"),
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
      bookingStart: new Date("2026-04-12T23:59:59.000+05:30"),
      bookingEnd: new Date("2026-04-13T03:00:00.000Z"),
    });
    await createEventBookingRecord(references, {
      customerName: "Starts After To Date",
      phoneNumber1: "7200000002",
      bookingStart: new Date("2026-04-13T00:00:00.000+05:30"),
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

  it("lists an event on its days in India", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const createEvent = (customerName: string, start: string, end: string) =>
      createEventBookingRecord(references, {
        customerName,
        bookingStart: new Date(`${start}:00+05:30`),
        bookingEnd: new Date(`${end}:00+05:30`),
      });
    await createEvent("Early morning", "2026-04-20T01:30", "2026-04-20T04:00");
    await createEvent("Until midnight", "2026-04-19T18:00", "2026-04-20T00:00");
    await createEvent("Overnight", "2026-04-20T22:00", "2026-04-21T02:00");
    // From before the end had to be after the start.
    await createEvent("Ends first", "2026-04-21T10:00", "2026-04-18T10:00");

    const listDays = async (fromDate: string, toDate: string) => {
      const response = await api
        .get("/event-bookings")
        .set("Authorization", `Bearer ${accessToken}`)
        .query({ fromDate, toDate });
      assert.equal(response.status, 200);
      return response.body.eventBookings.map(({ customerName }: { customerName: string }) => customerName).sort();
    };

    assert.deepEqual(await listDays("2026-04-19", "2026-04-19"), ["Until midnight"]);
    assert.deepEqual(await listDays("2026-04-20", "2026-04-20"), ["Early morning", "Overnight"]);
    assert.deepEqual(await listDays("2026-04-21", "2026-04-21"), ["Ends first", "Overnight"]);
    assert.deepEqual(await listDays("2026-04-22", "2026-04-22"), []);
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
    assert.deepEqual(
      storedServices.map((service) => ({
        contractedAmount: service.contractedAmount,
        customerPaidAmount: service.customerPaidAmount,
        grossCommission: service.grossCommission,
        deduction: service.deduction,
        commissionPaidAmount: service.commissionPaidAmount,
      })),
      [
        {
          contractedAmount: null,
          customerPaidAmount: null,
          grossCommission: null,
          deduction: null,
          commissionPaidAmount: null,
        },
        {
          contractedAmount: null,
          customerPaidAmount: null,
          grossCommission: null,
          deduction: null,
          commissionPaidAmount: null,
        },
      ],
    );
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

  it("creates, returns and updates an event booking made from an outgoing call", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const payload = buildEventBookingPayload(references, { mode: EventBookingMode.PHONE_OUT });

    const createResponse = await api
      .post("/event-bookings")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(payload);

    assert.equal(createResponse.status, 201, createResponse.body.error);
    assert.equal(createResponse.body.eventBooking.mode, "PHONE_OUT");

    const eventBookingId = createResponse.body.eventBooking.id;
    const readModes = async () => {
      const byIdResponse = await api
        .get(`/event-bookings/${eventBookingId}`)
        .set("Authorization", `Bearer ${accessToken}`);
      const listResponse = await api
        .get("/event-bookings")
        .set("Authorization", `Bearer ${accessToken}`);

      assert.equal(byIdResponse.status, 200);
      assert.equal(listResponse.status, 200);

      return {
        byId: byIdResponse.body.eventBooking.mode,
        list: listResponse.body.eventBookings.map((item: { id: string; mode: string }) => [item.id, item.mode]),
      };
    };
    const expectedModes = { byId: "PHONE_OUT", list: [[eventBookingId, "PHONE_OUT"]] };

    assert.deepEqual(await readModes(), expectedModes);

    const updateResponse = await api
      .put(`/event-bookings/${eventBookingId}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ ...payload, customerName: "Ananya Rao" });

    assert.equal(updateResponse.status, 200, updateResponse.body.error);
    assert.equal(updateResponse.body.eventBooking.customerName, "Ananya Rao");
    assert.equal(updateResponse.body.eventBooking.mode, "PHONE_OUT");
    assert.deepEqual(await readModes(), expectedModes);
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
    assert.equal(response.body.error, "mode must be one of PHONE_IN, WALK_IN, PHONE_OUT.");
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

  it("refuses a new event that doesn't end after it starts", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();

    for (const bookingEnd of ["2026-03-20T12:00:00.000Z", "2026-04-20T10:00:00.000Z"]) {
      const response = await api
        .post("/event-bookings")
        .set("Authorization", `Bearer ${accessToken}`)
        .send(buildEventBookingPayload(references, { bookingStart: "2026-04-20T10:00:00.000Z", bookingEnd }));

      assert.equal(response.status, 400);
      assert.deepEqual(response.body, { error: "The booking end must be after the start." });
    }

    assert.equal(await prisma.eventBooking.count(), 0);
  });

  it("refuses control characters in the text of an event, except tabs and line breaks", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const { id } = await createEventBookingRecord(references);
    const before = await prisma.eventBooking.findMany();
    const save = (method: "post" | "put", url: string, changes: EventBookingPayloadOverrides) =>
      api[method](url)
        .set("Authorization", `Bearer ${accessToken}`)
        .send(buildEventBookingPayload(references, { serviceProviderIds: [], ...changes }));

    for (const field of ["customerName", "phoneNumber1", "phoneNumber2", "phoneNumber3", "referredBy"] as const) {
      for (const response of [
        await save("post", "/event-bookings", { [field]: "98\u000076" }),
        await save("put", `/event-bookings/${id}`, { [field]: "98\u001b76" }),
      ]) {
        assert.equal(response.status, 400);
        assert.deepEqual(response.body, { error: `${field} must not contain control characters.` });
      }
    }
    assert.deepEqual(await prisma.eventBooking.findMany(), before);

    // A name that was pasted from a spreadsheet, which apps send back when something else changes.
    const response = await save("put", `/event-bookings/${id}`, { customerName: "Priya\tSharma\n& family" });
    assert.equal(response.status, 200);
    assert.equal(response.body.eventBooking.customerName, "Priya\tSharma\n& family");
  });

  it("refuses control characters in the filters of the list", async () => {
    const accessToken = await registerAndAuthenticate();

    for (const filter of ["name", "phoneNumber"]) {
      const response = await api
        .get("/event-bookings")
        .set("Authorization", `Bearer ${accessToken}`)
        .query({ [filter]: "98\u000076" });

      assert.equal(response.status, 400);
      assert.deepEqual(response.body, { error: `${filter} must not contain control characters.` });
    }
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

  it("updates an event booking with a full replacement payload", async () => {
    const accessToken = await registerAndAuthenticate();
    const originalReferences = await createReferences();
    const replacementReferences = await createReferences("CONFIRMED");
    const originalProvider = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const replacementProviderOne = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const replacementProviderTwo = await createServiceProviderRecord(`Provider ${crypto.randomUUID()}`);
    const existingEventBooking = await createEventBookingRecord(originalReferences);
    await bookable(existingEventBooking.id);
    await prisma.eventBooking.update({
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
        grossCommission: new Prisma.Decimal("500.00"),
        deduction: new Prisma.Decimal("25.00"),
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
    assert.equal(response.body.eventBooking.eventStatusId, replacementReferences.eventStatus.id);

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
    assert.equal(updatedEventBooking.eventStatusId, replacementReferences.eventStatus.id);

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
      [replacementProviderOne.id, replacementProviderTwo.id].sort(),
    );
    assert.equal(
      storedEventBooking?.serviceProviders.some((provider) => provider.id === originalProvider.id),
      false,
    );

    const storedServices = await listServicesForEventBooking(existingEventBooking.id);

    assert.deepEqual(
      storedServices.map((service) => service.serviceProviderId),
      [replacementProviderOne.id, replacementProviderTwo.id].sort(),
    );
    assert.deepEqual(
      storedServices.map((service) => ({
        contractedAmount: service.contractedAmount,
        customerPaidAmount: service.customerPaidAmount,
        grossCommission: service.grossCommission,
        deduction: service.deduction,
        commissionPaidAmount: service.commissionPaidAmount,
      })),
      [
        {
          contractedAmount: null,
          customerPaidAmount: null,
          grossCommission: null,
          deduction: null,
          commissionPaidAmount: null,
        },
        {
          contractedAmount: null,
          customerPaidAmount: null,
          grossCommission: null,
          deduction: null,
          commissionPaidAmount: null,
        },
      ],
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

  it("reports an unknown event booking before an unknown event status on update", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const { id } = await createEventBookingRecord(references);

    for (const [eventBookingId, error] of [
      ["missing-event-booking", "Event booking not found."],
      [id, "Event status not found."],
    ] as const) {
      const response = await api
        .put(`/event-bookings/${eventBookingId}`)
        .set("Authorization", `Bearer ${accessToken}`)
        .send(buildEventBookingPayload(references, { eventStatusId: "missing-event-status" }));

      assert.equal(response.status, 404);
      assert.equal(response.body.error, error);
    }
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

  it("returns not found when deleting an unknown event booking", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .delete("/event-bookings/missing-event-booking")
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Event booking not found.");
  });
});

describe("event status rules", { skip: !eventBookingTableExists }, () => {
  const closedMessage = "This event is closed, so its status can't change.";

  for (const type of ["CONFIRMED", "CLOSED", "CANCELLED", "CLOSED_LOST"] as const) {
    it(`refuse a new event with the type ${type}, enabled or not`, async () => {
      const accessToken = await registerAndAuthenticate();
      const references = await createReferences();

      for (const enabled of [true, false]) {
        const { id: eventStatusId } = await createEventStatus(type, enabled);

        assertRefused(
          await createEvent(accessToken, buildEventBookingPayload(references, { eventStatusId })),
          400,
          "New events must start with a Pursuit status.",
        );
      }

      assert.equal(await prisma.eventBooking.count(), 0);
    });
  }

  for (const [from, to] of [
    ["PURSUIT", "CONFIRMED"],
    ["PURSUIT", "CLOSED_LOST"],
    ["CONFIRMED", "CANCELLED"],
    ["CONFIRMED", "CLOSED"],
    ["CANCELLED", "CONFIRMED"],
    ["CLOSED_LOST", "PURSUIT"],
  ] as const) {
    it(`let an event move from ${from} to ${to}`, async () => {
      const accessToken = await registerAndAuthenticate();
      const references = await createReferences(from);
      const { id: eventStatusId } = await createEventStatus(to);

      for (const send of [
        (id: string) => updateEvent(accessToken, id, buildEventBookingPayload(references, { eventStatusId })),
        (id: string) => changeStatus(accessToken, id, eventStatusId),
      ]) {
        const { id } = await createEventBookingRecord(references);
        await bookable(id);
        const response = await send(id);

        assert.equal(response.status, 200, response.text);
        assert.equal(response.body.eventBooking.eventStatusId, eventStatusId);
        assert.equal((await readEvent(id)).eventStatusId, eventStatusId);
      }
    });
  }

  for (const [from, to, error] of [
    ["PURSUIT", "CLOSED", "An event can't move from Pursuit to Closed."],
    ["PURSUIT", "PURSUIT", "An event can't move from Pursuit to Pursuit."],
    ["CONFIRMED", "PURSUIT", "An event can't move from Confirmed to Pursuit."],
    ["CANCELLED", "CLOSED", "An event can't move from Cancelled to Closed."],
    ["CLOSED_LOST", "CONFIRMED", "An event can't move from Closed-Lost to Confirmed."],
    ["CLOSED", "CONFIRMED", closedMessage],
    ["CLOSED", "CLOSED", closedMessage],
  ] as const) {
    it(`refuse to move an event from ${from} to another status of type ${to}, and save nothing`, async () => {
      const accessToken = await registerAndAuthenticate();
      const references = await createReferences(from);
      const provider = await createServiceProviderRecord("Provider");
      const { id } = await createEventBookingRecord(references);
      const before = await readEvent(id);

      // For a disabled status the message is about the change too, because enabling it wouldn't help.
      for (const enabled of [true, false]) {
        const { id: eventStatusId } = await createEventStatus(to, enabled);
        const response = await updateEvent(
          accessToken,
          id,
          buildEventBookingPayload(references, {
            eventStatusId,
            customerName: "Ananya Rao",
            serviceProviderIds: [provider.id],
          }),
        );

        assertRefused(response, 409, error);
        assertRefused(await changeStatus(accessToken, id, eventStatusId), 409, error);
        assert.deepEqual(await readEvent(id), before);
      }
    });
  }

  it("let a closed event save other changes with the status it has", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences("CLOSED");
    const { id } = await createEventBookingRecord(references);

    const response = await updateEvent(
      accessToken,
      id,
      buildEventBookingPayload(references, { customerName: "Ananya Rao" }),
    );

    assert.equal(response.status, 200, response.text);
    const { eventStatusId, customerName } = await readEvent(id);
    assert.deepEqual(
      { eventStatusId, customerName },
      { eventStatusId: references.eventStatus.id, customerName: "Ananya Rao" },
    );
  });

  for (const [first, second, error, firstRequest] of [
    ["CANCELLED", "CLOSED", "An event can't move from Cancelled to Closed.", "PUT"],
    ["CLOSED", "CANCELLED", closedMessage, "PATCH"],
  ] as const) {
    it(`accept one of two changes at the same time, when ${first} by ${firstRequest} comes before ${second}`, async () => {
      const accessToken = await registerAndAuthenticate();
      const references = await createReferences("CONFIRMED");
      const firstStatus = await createEventStatus(first);
      const secondStatus = await createEventStatus(second);
      const { id } = await createEventBookingRecord(references);
      const put = (eventStatusId: string) =>
        updateEvent(accessToken, id, buildEventBookingPayload(references, { eventStatusId }));
      const patch = (eventStatusId: string) => changeStatus(accessToken, id, eventStatusId);
      const [sendFirst, sendSecond] = firstRequest === "PUT" ? [put, patch] : [patch, put];
      let responses: Array<ReturnType<typeof updateEvent>> = [];

      // Holds the first request after it has locked the event, so the second one starts before the first is saved.
      await prisma.$transaction(async (transactionClient) => {
        await transactionClient.$queryRaw`SELECT 1 FROM "EventStatus" WHERE "id" = ${firstStatus.id} FOR NO KEY UPDATE`;
        const firstResponse = sendFirst(firstStatus.id);
        await waitForBlockedStatement(lockStatuses);
        responses = [firstResponse, sendSecond(secondStatus.id)];
        await waitForBlockedStatement(lockEvent);
      });

      const [saved, refused] = await Promise.all(responses);

      assert.equal(saved!.status, 200, saved!.text);
      assertRefused(refused!, 409, error);
      assert.equal((await readEvent(id)).eventStatusId, firstStatus.id);
    });
  }
});

describe("changing only an event's status", { skip: !eventBookingTableExists }, () => {
  it("leaves its vendors, services, payments and other fields as they were", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const nextStatus = await createEventStatus("CONFIRMED");
    const lights = await createServiceProviderRecord("Lights");
    const catering = await createServiceProviderRecord("Catering");
    const { id } = await createEventBookingRecord(references, {
      serviceProviders: { connect: [{ id: lights.id }, { id: catering.id }] },
    });
    await prisma.service.create({
      data: {
        serviceProviderId: lights.id,
        eventBookingId: id,
        contractedAmount: "12000.00",
        customerPaidAmount: "11800.00",
        grossCommission: "1200.00",
        deduction: "50.00",
        commissionPaidAmount: "1150.00",
        payments: { create: { mode: "CASH", amount: "100.00", date: new Date("2026-04-12") } },
      },
    });
    await prisma.service.create({
      data: { serviceProviderId: catering.id, eventBookingId: id, contractedAmount: "45000.00" },
    });
    await bookable(id);
    const before = await readEvent(id);

    const response = await changeStatus(accessToken, id, nextStatus.id);

    assert.equal(response.status, 200, response.text);
    const after = await readEvent(id);
    assert.deepEqual(after, { ...before, eventStatusId: nextStatus.id, updatedAt: after.updatedAt });
    const { serviceProviders, services, serviceMode, requestId, requestCallId, ...eventBooking } = after;
    assert.deepEqual(response.body, { eventBooking: JSON.parse(JSON.stringify(eventBooking)) });
  });

  it("accepts the status that the event already has, even a closed and disabled one", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const { id: eventStatusId } = await createEventStatus("CLOSED", false);
    const { id } = await createEventBookingRecord(references, { eventStatusId });

    const response = await changeStatus(accessToken, id, eventStatusId);

    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.eventBooking.eventStatusId, eventStatusId);
  });

  it("answers 404 to an unknown event, then to an unknown status", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const { id } = await createEventBookingRecord(references);

    assertRefused(await changeStatus(accessToken, "missing-event", "missing-status"), 404, "Event booking not found.");
    assertRefused(await changeStatus(accessToken, id, "missing-status"), 404, "Event status not found.");
    assert.equal((await readEvent(id)).eventStatusId, references.eventStatus.id);
  });

  it("requires a status", async () => {
    const accessToken = await registerAndAuthenticate();
    const { id } = await createEventBookingRecord(await createReferences());

    for (const body of [{}, { eventStatusId: null }]) {
      const response = await api
        .patch(`/event-bookings/${id}/status`)
        .set("Authorization", `Bearer ${accessToken}`)
        .send(body);

      assertRefused(response, 400, "eventStatusId must be a string.");
    }
  });
});

describe("event booking requests without a status", { skip: !eventBookingTableExists }, () => {
  it("keep the event's status on update, even a closed and disabled one", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const { id: closedStatusId } = await createEventStatus("CLOSED", false);
    const { id } = await createEventBookingRecord(references, { eventStatusId: closedStatusId });
    const { eventStatusId: _, ...payload } = buildEventBookingPayload(references, { customerName: "Ananya Rao" });

    const response = await updateEvent(accessToken, id, payload);

    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.eventBooking.eventStatusId, closedStatusId);
    const { eventStatusId, customerName } = await readEvent(id);
    assert.deepEqual({ eventStatusId, customerName }, { eventStatusId: closedStatusId, customerName: "Ananya Rao" });
  });

  it("keep a status that changes while the update waits", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const nextStatus = await createEventStatus("CONFIRMED");
    const { id } = await createEventBookingRecord(references);
    const { eventStatusId: _, ...payload } = buildEventBookingPayload(references, { customerName: "Ananya Rao" });
    let pending: ReturnType<typeof updateEvent> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.eventBooking.update({ where: { id }, data: { eventStatusId: nextStatus.id } });
      pending = updateEvent(accessToken, id, payload);
      await waitForBlockedStatement(lockEvent);
    });

    const response = await pending!;
    assert.equal(response.status, 200, response.text);
    const { eventStatusId, customerName } = await readEvent(id);
    assert.deepEqual({ eventStatusId, customerName }, { eventStatusId: nextStatus.id, customerName: "Ananya Rao" });
  });

  it("are refused when the status is null, or when the event is new", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const { id } = await createEventBookingRecord(references);
    const before = await readEvent(id);
    const { eventStatusId: _, ...payload } = buildEventBookingPayload(references);

    for (const response of [
      await updateEvent(accessToken, id, { ...payload, eventStatusId: null }),
      await createEvent(accessToken, { ...payload, eventStatusId: null }),
      await createEvent(accessToken, payload),
    ]) {
      assertRefused(response, 400, "eventStatusId must be a string.");
    }

    assert.deepEqual(await readEvent(id), before);
    assert.equal(await prisma.eventBooking.count(), 1);
  });
});

describe("disabled event statuses", { skip: !eventBookingTableExists }, () => {
  it("can't be given to a new event", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const disabled = await createEventStatus("PURSUIT", false);

    assertRefused(
      await createEvent(accessToken, buildEventBookingPayload(references, { eventStatusId: disabled.id })),
      400,
      disabledStatusMessage,
    );
    assert.equal(await prisma.eventBooking.count(), 0);
  });

  it("can't be given to an existing event, and nothing else in that request is saved", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const disabled = await createEventStatus("CONFIRMED", false);
    const provider = await createServiceProviderRecord("Provider");
    const { id } = await createEventBookingRecord(references);
    const before = await readEvent(id);

    const response = await updateEvent(
      accessToken,
      id,
      buildEventBookingPayload(references, {
        eventStatusId: disabled.id,
        customerName: "Ananya Rao",
        serviceProviderIds: [provider.id],
      }),
    );

    assertRefused(response, 409, disabledStatusMessage);
    assertRefused(await changeStatus(accessToken, id, disabled.id), 409, disabledStatusMessage);
    assert.deepEqual(await readEvent(id), before);
  });

  it("stay on the events that have them, which can still be edited", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const disabled = await createEventStatus("PURSUIT", false);
    const { id } = await createEventBookingRecord(references, { eventStatusId: disabled.id });

    const response = await updateEvent(
      accessToken,
      id,
      buildEventBookingPayload(references, { eventStatusId: disabled.id, customerName: "Ananya Rao" }),
    );

    assert.equal(response.status, 200, response.text);
    const { eventStatusId, customerName } = await readEvent(id);
    assert.deepEqual({ eventStatusId, customerName }, { eventStatusId: disabled.id, customerName: "Ananya Rao" });
  });

  it("can be replaced with an enabled one", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences("CONFIRMED");
    const disabled = await createEventStatus("PURSUIT", false);
    const { id } = await createEventBookingRecord(references, { eventStatusId: disabled.id });
    await bookable(id);

    const response = await updateEvent(accessToken, id, buildEventBookingPayload(references));

    assert.equal(response.status, 200, response.text);
    assert.equal((await readEvent(id)).eventStatusId, references.eventStatus.id);
  });

  it("can't be chosen while someone else is disabling them", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const { id } = await createEventBookingRecord(references);

    for (const [send, type, refusedStatus] of [
      [(payload: EventBookingPayloadOverrides) => updateEvent(accessToken, id, payload), "CONFIRMED", 409],
      [(payload: EventBookingPayloadOverrides) => createEvent(accessToken, payload), "PURSUIT", 400],
    ] as const) {
      const eventStatus = await createEventStatus(type);
      let pending: ReturnType<typeof updateEvent> | undefined;

      await prisma.$transaction(async (transactionClient) => {
        await transactionClient.eventStatus.update({ where: { id: eventStatus.id }, data: { enabled: false } });
        pending = send(buildEventBookingPayload(references, { eventStatusId: eventStatus.id }));
        await waitForBlockedStatement(lockStatuses);
      });

      assertRefused(await pending!, refusedStatus, disabledStatusMessage);
      assert.equal(await prisma.eventBooking.count({ where: { eventStatusId: eventStatus.id } }), 0);
    }
  });

  it("can't be put back by a request that started before the event left them", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences("CONFIRMED");
    const disabled = await createEventStatus("CANCELLED", false);
    const { id } = await createEventBookingRecord(references, { eventStatusId: disabled.id });
    let pending: ReturnType<typeof updateEvent> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.eventBooking.update({
        where: { id },
        data: { eventStatusId: references.eventStatus.id },
      });
      pending = updateEvent(accessToken, id, buildEventBookingPayload(references, { eventStatusId: disabled.id }));
      await waitForBlockedStatement(lockEvent);
    });

    assertRefused(await pending!, 409, disabledStatusMessage);
    assert.equal((await readEvent(id)).eventStatusId, references.eventStatus.id);
  });

  it("don't stop a file from being added while the event's status changes", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const nextStatus = await createEventStatus("CONFIRMED");
    const { id } = await createEventBookingRecord(references);
    await bookable(id);
    let pending: ReturnType<typeof updateEvent> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.eventStatus.update({ where: { id: nextStatus.id }, data: { name: "Renamed" } });
      pending = updateEvent(accessToken, id, buildEventBookingPayload(references, { eventStatusId: nextStatus.id }));
      await waitForBlockedStatement(lockStatuses);
      // Not part of this transaction: it would wait here if the update locked the event more strongly than needed.
      await prisma.file.create({ data: { gcsPath: "files/new.pdf", extension: "pdf", eventBookingId: id } });
    });

    const response = await pending!;
    assert.equal(response.status, 200, response.text);
  });
});

describe("disabled event types", { skip: !eventBookingTableExists }, () => {
  it("can't be given to a new event", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const disabled = await createEventType(false);

    assertRefused(
      await createEvent(accessToken, buildEventBookingPayload(references, { eventTypeId: disabled.id })),
      400,
      disabledTypeMessage,
    );
    assert.equal(await prisma.eventBooking.count(), 0);
  });

  it("can't be given to an existing event, and nothing else in that request is saved", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const nextStatus = await createEventStatus("CONFIRMED");
    const disabled = await createEventType(false);
    const provider = await createServiceProviderRecord("Provider");
    const { id } = await createEventBookingRecord(references);
    const before = await readEvent(id);

    const response = await updateEvent(
      accessToken,
      id,
      buildEventBookingPayload(references, {
        eventStatusId: nextStatus.id,
        eventTypeId: disabled.id,
        customerName: "Ananya Rao",
        serviceProviderIds: [provider.id],
      }),
    );

    assertRefused(response, 409, disabledTypeMessage);
    assert.deepEqual(await readEvent(id), before);
  });

  it("stay on the events that have them, which can still be edited", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const disabled = await createEventType(false);
    const { id } = await createEventBookingRecord(references, { eventTypeId: disabled.id });

    const response = await updateEvent(
      accessToken,
      id,
      buildEventBookingPayload(references, { eventTypeId: disabled.id, customerName: "Ananya Rao" }),
    );

    assert.equal(response.status, 200, response.text);
    const { eventTypeId, customerName } = await readEvent(id);
    assert.deepEqual({ eventTypeId, customerName }, { eventTypeId: disabled.id, customerName: "Ananya Rao" });
  });

  it("can be replaced with an enabled one", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const disabled = await createEventType(false);
    const { id } = await createEventBookingRecord(references, { eventTypeId: disabled.id });

    const response = await updateEvent(accessToken, id, buildEventBookingPayload(references));

    assert.equal(response.status, 200, response.text);
    assert.equal((await readEvent(id)).eventTypeId, references.eventType.id);
  });

  it("can't be chosen while someone else is disabling them", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const { id } = await createEventBookingRecord(references);

    for (const [send, refusedStatus] of [
      [(payload: EventBookingPayloadOverrides) => updateEvent(accessToken, id, payload), 409],
      [(payload: EventBookingPayloadOverrides) => createEvent(accessToken, payload), 400],
    ] as const) {
      const eventType = await createEventType();
      let pending: ReturnType<typeof updateEvent> | undefined;

      await prisma.$transaction(async (transactionClient) => {
        await transactionClient.eventType.update({ where: { id: eventType.id }, data: { enabled: false } });
        pending = send(buildEventBookingPayload(references, { eventTypeId: eventType.id }));
        await waitForBlockedStatement(lockType);
      });

      assertRefused(await pending!, refusedStatus, disabledTypeMessage);
      assert.equal(await prisma.eventBooking.count({ where: { eventTypeId: eventType.id } }), 0);
    }
  });

  it("can't be put back by a request that started before the event left them", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const disabled = await createEventType(false);
    const { id } = await createEventBookingRecord(references, { eventTypeId: disabled.id });
    let pending: ReturnType<typeof updateEvent> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.eventBooking.update({
        where: { id },
        data: { eventTypeId: references.eventType.id },
      });
      pending = updateEvent(accessToken, id, buildEventBookingPayload(references, { eventTypeId: disabled.id }));
      await waitForBlockedStatement(lockEvent);
    });

    assertRefused(await pending!, 409, disabledTypeMessage);
    assert.equal((await readEvent(id)).eventTypeId, references.eventType.id);
  });
});

describe("event types on events", { skip: !eventBookingTableExists }, () => {
  it("can be chosen and kept when their base type is disabled", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const { id: eventBaseTypeId } = await prisma.eventBaseType.findFirstOrThrow({ where: { name: "Marriage" } });
    await prisma.eventBaseType.update({ where: { id: eventBaseTypeId }, data: { enabled: false } });
    const { id: eventTypeId } = await prisma.eventType.create({ data: { name: "Muhurtham", eventBaseTypeId } });
    const payload = buildEventBookingPayload(references, { eventTypeId });
    const { id } = await createEventBookingRecord(references);

    const created = await createEvent(accessToken, payload);
    assert.equal(created.status, 201, created.text);
    assert.equal(created.body.eventBooking.eventTypeId, eventTypeId);

    for (const customerName of ["Priya Sharma", "Ananya Rao"]) {
      const updated = await updateEvent(accessToken, id, { ...payload, customerName });

      assert.equal(updated.status, 200, updated.text);
      const event = await readEvent(id);
      assert.deepEqual([event.eventTypeId, event.customerName], [eventTypeId, customerName]);
    }
  });

  it("are checked after the event and its status, and before its service providers", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const { id } = await createEventBookingRecord(references);
    const unknownProvider = buildEventBookingPayload(references, { serviceProviderIds: ["missing-provider"] });
    const unknownType = { ...unknownProvider, eventTypeId: "missing-type" };
    const unknownStatus = { ...unknownType, eventStatusId: "missing-status" };

    assertRefused(await updateEvent(accessToken, "missing-event", unknownStatus), 404, "Event booking not found.");

    for (const send of [
      (payload: EventBookingPayloadOverrides) => updateEvent(accessToken, id, payload),
      (payload: EventBookingPayloadOverrides) => createEvent(accessToken, payload),
    ]) {
      assertRefused(await send(unknownStatus), 404, "Event status not found.");
      assertRefused(await send(unknownType), 404, "Event type not found.");
      assertRefused(await send(unknownProvider), 404, "Service provider not found.");
    }
  });
});

describe("vendors with payments", { skip: !eventBookingTableExists }, () => {
  type PaymentRow = { kind: PaymentKind; removedAt?: Date };

  type Totals = { customerPaidAmount?: string; commissionPaidAmount?: string };

  const createVendor = async (
    eventBookingId: string,
    name: string,
    payments: PaymentRow[] = [],
    totals: Totals = {},
  ) => {
    const vendor = await createServiceProviderRecord(name);
    await prisma.eventBooking.update({
      where: { id: eventBookingId },
      data: { serviceProviders: { connect: { id: vendor.id } } },
    });
    const service = await prisma.service.create({
      data: {
        serviceProviderId: vendor.id,
        eventBookingId,
        ...totals,
        payments: {
          create: payments.map((payment) => ({
            mode: "CASH",
            amount: "100.00",
            date: new Date("2026-04-12"),
            ...payment,
          })),
        },
      },
    });

    return { vendorId: vendor.id, serviceId: service.id };
  };

  const stayMessage = (names: string) =>
    `${names} can't be taken off this event, because payments are recorded for them.`;
  const deleteEvent = (accessToken: string, id: string) =>
    api.delete(`/event-bookings/${id}`).set("Authorization", `Bearer ${accessToken}`);
  const deleteMessage = "An event with payments can't be deleted.";

  for (const kind of ["CUSTOMER", "COMMISSION", "UNSORTED"] as const) {
    it(`keeps a vendor that has payments: ${kind}`, async () => {
      const accessToken = await registerAndAuthenticate();
      const references = await createReferences();
      const { id } = await createEventBookingRecord(references);
      await createVendor(id, "Lights", [{ kind }]);
      await createVendor(id, "Flowers");
      const catering = await createServiceProviderRecord("Catering");
      const before = await readEvent(id);

      const response = await updateEvent(
        accessToken,
        id,
        buildEventBookingPayload(references, { customerName: "Ananya Rao", serviceProviderIds: [catering.id] }),
      );

      assertRefused(response, 409, stayMessage("Lights"));
      assert.deepEqual(await readEvent(id), before);
    });
  }

  // A total can be older than the payments that it would consist of.
  for (const totals of [{ customerPaidAmount: "7000.00" }, { commissionPaidAmount: "300.00" }]) {
    it(`keeps a vendor and its event for a total without payments: ${Object.keys(totals)[0]}`, async () => {
      const accessToken = await registerAndAuthenticate();
      const references = await createReferences();
      const { id } = await createEventBookingRecord(references);
      await createVendor(id, "Lights", [], totals);
      const before = await readEvent(id);

      assertRefused(
        await updateEvent(accessToken, id, buildEventBookingPayload(references)),
        409,
        stayMessage("Lights"),
      );
      assertRefused(await deleteEvent(accessToken, id), 409, deleteMessage);
      assert.deepEqual(await readEvent(id), before);
    });
  }

  it("lets a vendor and its event go when the totals are 0 and all payments were removed", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const removed = [{ kind: "CUSTOMER", removedAt: new Date("2026-04-13") }] satisfies PaymentRow[];
    const zero = { customerPaidAmount: "0.00", commissionPaidAmount: "0.00" };
    const { id } = await createEventBookingRecord(references);
    await createVendor(id, "Lights", removed, zero);
    const response = await updateEvent(accessToken, id, buildEventBookingPayload(references));
    assert.equal(response.status, 200, response.text);
    await createVendor(id, "Music", removed, zero);

    assert.equal((await deleteEvent(accessToken, id)).status, 204);
    assert.equal(await prisma.eventBooking.count(), 0);
  });

  it("keeps an event for the payments of one of its vendors, with its follow-ups", async () => {
    const accessToken = await registerAndAuthenticate();
    const { id } = await createEventBookingRecord(await createReferences());
    await createVendor(id, "Flowers");
    await createVendor(id, "Lights", [{ kind: "UNSORTED" }]);
    await prisma.followup.create({
      data: { type: "BOOKING", dueDate: new Date("2026-04-12"), number: 1, eventBookingId: id },
    });
    const before = await readEvent(id);

    assertRefused(await deleteEvent(accessToken, id), 409, deleteMessage);
    assert.deepEqual(await readEvent(id), before);
    assert.equal(await prisma.followup.count(), 1);
  });

  it("keeps an event whose payment is still being saved when it is deleted", async () => {
    const accessToken = await registerAndAuthenticate();
    const { id } = await createEventBookingRecord(await createReferences());
    const { serviceId } = await createVendor(id, "Lights");
    let pending: Promise<Awaited<ReturnType<typeof deleteEvent>>> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.payment.create({
        data: { mode: "CASH", amount: "100.00", date: new Date("2026-04-12"), kind: "CUSTOMER", serviceId },
      });
      // Calling then() is what sends it.
      pending = deleteEvent(accessToken, id).then((response) => response);
      await waitForBlockedStatement(lockServices);
    });

    assertRefused(await pending!, 409, deleteMessage);
    assert.equal(await prisma.payment.count({ where: { serviceId } }), 1);
  });

  it("names every vendor that has to stay", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const { id } = await createEventBookingRecord(references);
    await createVendor(id, "Music", [{ kind: "CUSTOMER" }, { kind: "COMMISSION" }]);
    await createVendor(id, "Flowers");
    await createVendor(id, "catering", [{ kind: "CUSTOMER" }]);
    const before = await readEvent(id);

    const response = await updateEvent(accessToken, id, buildEventBookingPayload(references));

    assertRefused(response, 409, stayMessage("catering, Music"));
    assert.deepEqual(await readEvent(id), before);
  });

  it("takes off a vendor without payments, and one whose payments were all removed", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const { id } = await createEventBookingRecord(references);
    const lights = await createVendor(id, "Lights", [{ kind: "CUSTOMER" }]);
    await createVendor(id, "Flowers");
    await createVendor(id, "Music", [{ kind: "CUSTOMER", removedAt: new Date("2026-04-13") }]);

    const response = await updateEvent(
      accessToken,
      id,
      buildEventBookingPayload(references, { serviceProviderIds: [lights.vendorId] }),
    );

    assert.equal(response.status, 200, response.text);
    const { serviceProviders, services } = await readEvent(id);
    assert.deepEqual(serviceProviders.map((vendor) => vendor.id), [lights.vendorId]);
    assert.deepEqual(services.map((service) => service.id), [lights.serviceId]);
    assert.deepEqual((await prisma.payment.findMany()).map(({ serviceId }) => serviceId), [lights.serviceId]);
  });

  it("keeps payments when a vendor is taken off at the same moment", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();

    for (let round = 1; round <= 20; round += 1) {
      const { id } = await createEventBookingRecord(references);
      const { serviceId } = await createVendor(id, `Lights ${round}`);

      const [payment, change] = await Promise.all([
        api.post("/payments").set("Authorization", `Bearer ${accessToken}`).send({
          mode: "CASH",
          amount: "100.00",
          date: "2026-04-12",
          serviceId,
          kind: "CUSTOMER",
          requestId: crypto.randomUUID(),
        }),
        updateEvent(accessToken, id, buildEventBookingPayload(references)),
      ]);

      const { serviceProviders, services } = await readEvent(id);
      const stored = [serviceProviders.length, services.length, await prisma.payment.count({ where: { serviceId } })];

      if (payment.status === 201) {
        assertRefused(change, 409, stayMessage(`Lights ${round}`));
        assert.deepEqual(stored, [1, 1, 1]);
      } else {
        assertRefused(payment, 404, "Service not found.");
        assert.equal(change.status, 200, change.text);
        assert.deepEqual(stored, [0, 0, 0]);
      }
    }
  });

  it("keeps a payment that is still being saved when its vendor is taken off", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const { id } = await createEventBookingRecord(references);
    const { serviceId } = await createVendor(id, "Lights");
    let pending: ReturnType<typeof updateEvent> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.payment.create({
        data: { mode: "CASH", amount: "100.00", date: new Date("2026-04-12"), kind: "CUSTOMER", serviceId },
      });
      pending = updateEvent(accessToken, id, buildEventBookingPayload(references));
      await waitForBlockedStatement(lockServices);
    });

    assertRefused(await pending!, 409, stayMessage("Lights"));
    assert.equal(await prisma.payment.count({ where: { serviceId } }), 1);
  });
});
