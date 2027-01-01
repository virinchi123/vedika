import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import type { Prisma } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import { assertAnswer, createEventBooking, createStatus, createType } from "./event-test-utils.js";
import { api, authenticateAs, setupIntegrationTestLifecycle } from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

let accessToken: string;

beforeEach(async () => {
  accessToken = await authenticateAs("MANAGER");
});

const search = (body: object, token = accessToken) =>
  api.post("/event-bookings/search").set("Authorization", `Bearer ${token}`).send(body);

const searchIds = async (body: object): Promise<string[]> => {
  const response = await search(body);

  assertAnswer(response, 200);

  const ids = response.body.eventCards.map(({ id }: { id: string }) => id);
  assert.equal(response.body.total, ids.length);

  return ids;
};

const createEventBetween = (bookingStart: string, bookingEnd: string) =>
  createEventBooking("PURSUIT", { bookingStart: new Date(bookingStart), bookingEnd: new Date(bookingEnd) });

/** Events that differ in what `detailsOf` gives for each. The later ones are created later. */
const createEvents = async (
  count: number,
  detailsOf: (index: number) => Partial<Prisma.EventBookingCreateManyInput>,
): Promise<void> => {
  const event = {
    mode: "PHONE_IN",
    eventStatusId: await createStatus("PURSUIT"),
    eventTypeId: await createType(),
    bookingStart: new Date("2027-04-20T10:00:00.000Z"),
    bookingEnd: new Date("2027-04-20T12:00:00.000Z"),
    customerName: "Priya Sharma",
    phoneNumber1: "9876543210",
  } as const;

  await prisma.eventBooking.createMany({
    data: Array.from({ length: count }, (_, index) => ({
      ...event,
      id: `event-${String(index + 1).padStart(2, "0")}`,
      createdAt: new Date(Date.UTC(2027, 0, 1, 0, index)),
      ...detailsOf(index),
    })),
  });
};

const eventIds = (first: number, last: number): string[] =>
  Array.from(
    { length: Math.abs(last - first) + 1 },
    (_, index) => `event-${String(first + Math.sign(last - first) * index).padStart(2, "0")}`,
  );

describe("POST /event-bookings/search", () => {
  it("answers a card with what the app shows of an event", async () => {
    const eventStatusId = await createStatus("CLOSED", { name: "Completed" });
    const eventTypeId = await createType();
    const eventType = await prisma.eventType.findUniqueOrThrow({
      where: { id: eventTypeId },
      select: { id: true, name: true },
    });
    const id = await createEventBooking("PURSUIT", { eventStatusId, eventTypeId });
    await prisma.customerInteraction.create({
      data: {
        interactionType: "PHONE_IN",
        occurredAt: new Date("2027-04-12T10:00:00.000Z"),
        eventBookings: { connect: { id } },
      },
    });

    assertAnswer(await search({}), 200, {
      eventCards: [
        {
          id,
          eventType,
          customerName: "Priya Sharma",
          eventStatus: { id: eventStatusId, name: "Completed", type: "CLOSED" },
          bookingStart: "2027-04-20T10:00:00.000Z",
          callCount: 1,
        },
      ],
      page: 1,
      pageSize: 20,
      total: 1,
    });
  });

  for (const [criteria, detailsOf, expectedIds] of [
    [{}, () => ({}), eventIds(45, 1)],
    [{ name: "priya" }, () => ({}), eventIds(45, 1)],
    [
      { day: "2027-04-20" },
      (index: number) => ({ bookingStart: new Date(Date.UTC(2027, 3, 20, 10, -index)) }),
      eventIds(45, 1),
    ],
    // The ids decide, because they start at the same time.
    [{ day: "2027-04-20" }, () => ({}), eventIds(1, 45)],
  ] as const) {
    it(`answers ${JSON.stringify(criteria)} in pages of 20, ${expectedIds[0]} first`, async () => {
      await createEvents(45, detailsOf);

      for (const [page, ids] of [
        [undefined, expectedIds.slice(0, 20)],
        [1, expectedIds.slice(0, 20)],
        [2, expectedIds.slice(20, 40)],
        [3, expectedIds.slice(40)],
        [4, []],
        [Number.MAX_SAFE_INTEGER, []],
      ] as const) {
        const response = await search({ ...criteria, page });

        assertAnswer(response, 200);
        assert.deepEqual(
          response.body.eventCards.map(({ id }: { id: string }) => id),
          ids,
        );
        assert.equal(response.body.page, page ?? 1);
        assert.equal(response.body.pageSize, 20);
        assert.equal(response.body.total, 45);
      }
    });
  }

  it("answers an empty first page when there are no events", async () => {
    for (const body of [{}, { day: "2027-04-20" }, { name: "priya" }]) {
      assertAnswer(await search(body), 200, { eventCards: [], page: 1, pageSize: 20, total: 0 });
    }
  });

  it("finds an event on each day of its booking in India, and on none beside them", async () => {
    // From the first minute of 20 April to the first minute of 22 April.
    const event = await createEventBetween("2027-04-19T18:30:00.000Z", "2027-04-21T18:31:00.000Z");

    for (const [day, ids] of [
      ["2027-04-19", []],
      ["2027-04-20", [event]],
      ["2027-04-21", [event]],
      ["2027-04-22", [event]],
      ["2027-04-23", []],
    ] as const) {
      assert.deepEqual(await searchIds({ day }), ids, day);
    }
  });

  it("doesn't count the day that starts when the event ends", async () => {
    const event = await createEventBetween("2027-04-20T10:00:00.000Z", "2027-04-20T18:30:00.000Z");

    assert.deepEqual(await searchIds({ day: "2027-04-20" }), [event]);
    assert.deepEqual(await searchIds({ day: "2027-04-21" }), []);
  });

  it("finds an old event that ends before or when it starts, on its start day only", async () => {
    const endsBefore = await createEventBetween("2027-04-20T10:00:00.000Z", "2027-04-18T10:00:00.000Z");
    // Both at midnight in India, the start of 20 April.
    const endsAtStart = await createEventBetween("2027-04-19T18:30:00.000Z", "2027-04-19T18:30:00.000Z");

    assert.deepEqual(await searchIds({ day: "2027-04-20" }), [endsAtStart, endsBefore]);

    for (const day of ["2027-04-17", "2027-04-18", "2027-04-19", "2027-04-21"]) {
      assert.deepEqual(await searchIds({ day }), [], day);
    }
  });

  it("finds nothing on the first and last days that can be written", async () => {
    await createEventBooking("PURSUIT");

    assert.deepEqual(await searchIds({ day: "0100-01-01" }), []);
    assert.deepEqual(await searchIds({ day: "9999-12-31" }), []);
  });

  it("puts the best match of a name first, then the newest", async () => {
    const names = ["Lakshman", "Vijayalakshmi", "Laxmi Devi", "Ramesh", "Lakshmipathi", "Lakshmi"];
    await createEvents(names.length, (index) => ({ customerName: names[index]! }));

    assert.deepEqual(await searchIds({ name: "lakshmi" }), ["event-06", "event-03", "event-05", "event-02", "event-01"]);
  });

  it("refuses a search that it can't do", async () => {
    await createEventBooking("PURSUIT");
    const noDay = "day must be a valid date in YYYY-MM-DD format.";
    const noName = "The name needs at least one letter or digit.";
    const noPage = "page must be a whole number from 1.";

    for (const [body, error] of [
      [{ day: "2027-04-20", name: "priya" }, "Search by day or by name, not by both."],
      [{ day: "2027-02-30" }, noDay],
      [{ day: "20-04-2027" }, noDay],
      [{ day: "" }, "day is required."],
      [{ day: 20270420 }, "day must be a string."],
      [{ name: "a".repeat(61) }, "The name must be 60 characters or fewer."],
      [{ name: "" }, noName],
      [{ name: "   " }, noName],
      [{ name: "---" }, noName],
      [{ name: "\u{1F600}" }, noName],
      [{ name: "\u2764\uFE0F" }, noName],
      [{ name: 5 }, "name must be a string."],
      [{ page: 0 }, noPage],
      [{ page: -1 }, noPage],
      [{ page: 1.5 }, noPage],
      [{ page: "2" }, noPage],
      [{ page: null }, noPage],
      [[], "body must be an object."],
    ] as const) {
      assertAnswer(await search(body), 400, { error });
    }

    assertAnswer(await search({ name: "a".repeat(60) }), 200);
  });

  it("is denied to a Viewer, without any event data", async () => {
    await createEventBooking("PURSUIT");

    assertAnswer(await search({}, await authenticateAs("VIEWER")), 403, {
      error: "You are not authorized to perform this action.",
    });
  });
});
