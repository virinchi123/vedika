import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import pg from "pg";

import type { EventStatusType } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import { assertAnswer, createEventBooking } from "./event-test-utils.js";
import { api, authenticateAs, setupIntegrationTestLifecycle } from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

let token: string;

beforeEach(async () => {
  token = await authenticateAs("VIEWER");
  await prisma.serviceProvider.createMany({
    data: ["Lamps", "Speakers"].map((name) => ({ id: name.toLowerCase(), name, commissionRate: 10 })),
  });
});

const get = (path: string, query: object = {}) => api.get(path).query(query).set("Authorization", `Bearer ${token}`);
const list = (query?: object) => get("/event-bookings/booked-services", query);

const createEvent = (type: EventStatusType, id: string, day: string, vendorIds: string[] = []) =>
  createEventBooking(type, {
    id,
    bookingStart: new Date(`${day}T10:00:00.000Z`),
    bookingEnd: new Date(`${day}T12:00:00.000Z`),
    vendorIds,
  });

const readIds = ({ body }: { body: { eventBookings: { id: string }[] } }) => body.eventBookings.map(({ id }) => id);

describe("GET /event-bookings/booked-services", () => {
  it("has the confirmed and closed events, whether or not their status is enabled, and no others", async () => {
    for (const type of ["PURSUIT", "CONFIRMED", "CLOSED", "CANCELLED", "CLOSED_LOST"] as const) {
      await createEvent(type, type, "2027-04-20");
    }

    await prisma.eventStatus.updateMany({ data: { enabled: false } });

    assert.deepEqual(readIds(await list()), ["CONFIRMED", "CLOSED"]);
  });

  it("gives the vendors and services as GET /event-bookings/:id does", async () => {
    const id = await createEvent("CONFIRMED", "event", "2027-04-20", ["speakers", "lamps"]);
    await prisma.service.updateMany({
      where: { eventBookingId: id, serviceProviderId: "lamps" },
      data: {
        contractedAmount: "12000",
        customerPaidAmount: "11800.5",
        grossCommission: "1200",
        deduction: "0",
        commissionPaidAmount: "1150.25",
      },
    });
    const { eventBooking } = (await get(`/event-bookings/${id}`)).body;

    const response = await list();

    assertAnswer(response, 200, {
      eventBookings: [
        {
          id,
          customerName: "Priya Sharma",
          eventTypeId: eventBooking.eventTypeId,
          eventStatusId: eventBooking.eventStatusId,
          bookingStart: "2027-04-20T10:00:00.000Z",
          bookingEnd: "2027-04-20T12:00:00.000Z",
          serviceProviderIds: ["lamps", "speakers"],
          services: eventBooking.services,
        },
      ],
      nextCursor: null,
    });
    const [lamps, speakers] = response.body.eventBookings[0].services;
    assert.equal(lamps.customerPaidAmount, "11800.50");
    assert.equal(speakers.contractedAmount, null);
  });

  it("gives every event once, the newest booking start first, and those of the same time by id", async () => {
    await createEvent("CONFIRMED", "b", "2027-04-20");
    await createEvent("CLOSED", "d", "2027-04-20");
    await createEvent("CONFIRMED", "last", "2027-04-19");
    await createEvent("CONFIRMED", "a", "2027-04-20");
    await createEvent("CONFIRMED", "first", "2027-04-21");
    await createEvent("PURSUIT", "c", "2027-04-20");
    const pages: string[][] = [];
    let cursor: string | undefined;

    do {
      const response = await list({ limit: 2, cursor });
      assertAnswer(response, 200);
      pages.push(readIds(response));
      cursor = response.body.nextCursor ?? undefined;
    } while (cursor !== undefined);

    assert.deepEqual(pages, [["first", "d"], ["b", "a"], ["last"]]);
  });

  it("has no next page when the events fill the last one exactly", async () => {
    await createEvent("CONFIRMED", "a", "2027-04-20");
    await createEvent("CONFIRMED", "b", "2027-04-20");

    const response = await list({ limit: 2 });

    assert.deepEqual(readIds(response), ["b", "a"]);
    assert.equal(response.body.nextCursor, null);
  });

  it("gives at most 500 events, and refuses a limit that isn't a number from 1", async () => {
    const eventStatusId = (await prisma.eventStatus.create({ data: { name: "Booked", type: "CONFIRMED" } })).id;
    await createEvent("CONFIRMED", "event", "2027-04-20");
    const event = await prisma.eventBooking.findUniqueOrThrow({ where: { id: "event" } });
    await prisma.eventBooking.createMany({
      data: Array.from({ length: 500 }, (_item, index) => ({ ...event, id: `event-${index}`, eventStatusId })),
    });

    assert.equal(readIds(await list({ limit: 501 })).length, 500);
    assert.equal(readIds(await list()).length, 20);

    for (const limit of ["0", "-1", "ten"]) {
      assertAnswer(await list({ limit }), 400, { error: "limit must be a positive integer." });
    }
  });

  it("asks the database as often for many events as for one", async (context) => {
    const { query } = pg.Pool.prototype;
    const spy = context.mock.method(pg.Pool.prototype, "query", function (this: pg.Pool, ...args: unknown[]) {
      return Reflect.apply(query, this, args) as unknown;
    });
    const countQueries = async (expectedEvents: number): Promise<number> => {
      spy.mock.resetCalls();
      assert.equal(readIds(await list()).length, expectedEvents);

      return spy.mock.callCount();
    };
    await createEvent("CONFIRMED", "0", "2027-04-20", ["lamps", "speakers"]);
    const forOne = await countQueries(1);

    for (const id of ["1", "2", "3", "4"]) {
      await createEvent("CONFIRMED", id, "2027-04-20", ["lamps", "speakers"]);
    }

    assert.ok(forOne > 0);
    assert.equal(await countQueries(5), forOne);
  });
});
