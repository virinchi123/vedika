import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { prisma } from "../src/lib/prisma.js";
import { assertAnswer, createEventBooking, createStatus } from "./event-test-utils.js";
import {
  api,
  authenticateAs,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";
import { createCall, withOldLinks } from "./old-call-links.js";

type Query = Record<string, string>;
type Row = { id: string; eventBookingIds: string[] };

const states = ["untagged", "tagged", "ignored"] as const;
const ignoredOn = new Date("2027-04-13T10:00:00.000Z");
// Monday 12 to Sunday 18 April in India, and the week after it.
const week = { fromDate: "2027-04-12", toDate: "2027-04-18" };
const nextWeek = { fromDate: "2027-04-19", toDate: "2027-04-25" };
const sundayNight = new Date("2027-04-18T18:29:00.000Z"); // 23:59 in India.
const mondayMidnight = new Date("2027-04-18T18:30:00.000Z");

setupIntegrationTestLifecycle();

let accessToken: string;

beforeEach(async () => {
  accessToken = await authenticateAs("VIEWER");
});

const getCalls = (query: Query, token = accessToken) =>
  api.get("/customer-interactions").query(query).set("Authorization", `Bearer ${token}`);

const getCounts = (query: Query = week, token = accessToken) =>
  api.get("/customer-interactions/counts").query(query).set("Authorization", `Bearer ${token}`);

const readRows = async (query: Query) => {
  const response = await getCalls(query);

  assertAnswer(response, 200);

  return response.body.customerInteractions;
};

const readIds = async (query: Query): Promise<string[]> => (await readRows(query)).map(({ id }: Row) => id);

const readLists = async (query: Query = {}) => ({
  untagged: await readIds({ state: "untagged", ...query }),
  tagged: await readIds({ state: "tagged", ...query }),
  ignored: await readIds({ state: "ignored", ...query }),
});

const createWalkIn = (eventBookingIds: string[] = [], walkInIgnoredOn: Date | null = null) =>
  prisma.customerInteraction.create({
    data: {
      interactionType: "WALK_IN",
      occurredAt: new Date("2027-04-12T10:00:00.000Z"),
      ignoredOn: walkInIgnoredOn,
      eventBookings: { connect: eventBookingIds.map((id) => ({ id })) },
    },
  });

/** Calls of 14 April, an hour apart, the newest first in each list. */
const createCallsOfEachKind = async () => {
  const event = await createEventBooking("PURSUIT");
  const at = (hour: number) => ({ occurredAt: new Date(Date.UTC(2027, 3, 14, hour)) });
  const tagged = { eventBookingIds: [event] };

  await createWalkIn();
  await createWalkIn([event]);
  await createWalkIn([], ignoredOn);

  return {
    untagged: [
      await createCall({ ...at(12), interactionType: "PHONE_IN" }),
      await createCall({ ...at(11), interactionType: "PHONE_OUT" }),
      await createCall({ ...at(10), interactionType: "MISSED_CALL" }),
    ],
    tagged: [
      await createCall({ ...at(9), ...tagged, interactionType: "PHONE_IN" }),
      await createCall({ ...at(8), ...tagged, interactionType: "PHONE_OUT" }),
      // Both from before the server refused them.
      await createCall({ ...at(7), ...tagged, interactionType: "MISSED_CALL" }),
      await createCall({ ...at(6), ...tagged, ignoredOn }),
    ],
    ignored: [
      await createCall({ ...at(5), ignoredOn }),
      await createCall({ ...at(4), ignoredOn, interactionType: "MISSED_CALL" }),
    ],
  };
};

describe("GET /customer-interactions?state", () => {
  it("has every kind of call in exactly one list, newest first, and no walk-in", async () => {
    const calls = await createCallsOfEachKind();

    assert.deepEqual(await readLists(), calls);
  });

  it("answers a tagged call with its event", async () => {
    const eventStatusId = await createStatus("CONFIRMED", { name: "Booked" });
    const event = await createEventBooking("PURSUIT", { eventStatusId, customerName: "Priya Sharma" });
    const call = await createCall({ eventBookingIds: [event] });
    const [row] = await readRows({ state: "tagged" });
    const single = await api.get(`/customer-interactions/${call}`).set("Authorization", `Bearer ${accessToken}`);

    assert.deepEqual(row, {
      ...single.body.customerInteraction,
      eventBookingIds: [event],
      events: [
        {
          id: event,
          customerName: "Priya Sharma",
          bookingStart: "2027-04-20T10:00:00.000Z",
          eventStatus: { id: eventStatusId, name: "Booked", type: "CONFIRMED" },
        },
      ],
    });
  });

  it("answers an untagged and an ignored call with nothing of an event", async () => {
    await createCallsOfEachKind();

    for (const state of ["untagged", "ignored"]) {
      for (const row of await readRows({ state })) {
        assert.equal("events" in row, false, state);
        assert.deepEqual(row.eventBookingIds, [], state);
      }
    }
  });

  it("answers the events of a call from before by their start, then by id", async () => {
    const later = await createEventBooking("PURSUIT", { bookingStart: new Date("2027-04-19T10:00:00.000Z") });
    const sameStart = [await createEventBooking("CONFIRMED"), await createEventBooking("CANCELLED")].sort();
    const first = await createEventBooking("CLOSED", { bookingStart: new Date("2020-04-19T10:00:00.000Z") });

    await withOldLinks(async () => {
      await createCall({ eventBookingIds: [...sameStart, later, first] });
      const [row] = await readRows({ state: "tagged" });

      assert.deepEqual(
        row.events.map(({ id }: Row) => id),
        [first, later, ...sameStart],
      );
      assert.deepEqual([...row.eventBookingIds].sort(), [first, later, ...sameStart].sort());
    });
  });

  it("answers a call as it was found, also when it is tagged or untagged meanwhile", async () => {
    const event = await createEventBooking("PURSUIT");

    for (const [state, eventBookingIds, change] of [
      ["untagged", [], { connect: { id: event } }],
      ["tagged", [event], { disconnect: { id: event } }],
    ] as const) {
      const id = await createCall({ eventBookingIds: [...eventBookingIds] });
      // The list has found its calls when it asks for their voice notes, and waits there.
      const reading = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`LOCK TABLE "VoiceNote" IN ACCESS EXCLUSIVE MODE`;
        const rows = readRows({ state });
        await waitForBlockedStatement('SELECT "public"."VoiceNote"');
        await prisma.customerInteraction.update({ where: { id }, data: { eventBookings: change } });

        // Not the promise itself, or the lock would stay until the list is read.
        return { rows };
      });
      const [row] = await reading.rows;

      assert.equal(row.id, id);
      assert.deepEqual(row.eventBookingIds, eventBookingIds, state);
      assert.equal(row.events?.length, state === "tagged" ? 1 : undefined, state);
      await prisma.customerInteraction.delete({ where: { id } });
    }
  });

  it("puts the last minute of Sunday and the first of Monday, in India, into their own weeks", async () => {
    const detailsByState = {
      untagged: {},
      tagged: { eventBookingIds: [await createEventBooking("PURSUIT")] },
      ignored: { ignoredOn },
    };

    for (const state of states) {
      const details = detailsByState[state];
      const sunday = await createCall({ ...details, occurredAt: sundayNight });
      const monday = await createCall({ ...details, occurredAt: mondayMidnight });

      assert.deepEqual(await readIds({ state, ...week }), [sunday], state);
      assert.deepEqual(await readIds({ state, ...nextWeek }), [monday], state);
    }
  });

  it("gives 250 calls on three pages without a gap or a repeat, also with equal times", async () => {
    const start = Date.UTC(2027, 3, 12);
    const event = await createEventBooking("PURSUIT");
    const calls = Array.from({ length: 250 }, (_, index) => ({
      id: crypto.randomUUID(),
      interactionType: "PHONE_IN" as const,
      // Seven at each time, so that both page ends stand between equal ones.
      occurredAt: new Date(start + Math.floor(index / 7) * 60_000),
    }));

    await prisma.customerInteraction.createMany({ data: calls });
    // Between them, but in other lists.
    await createCall({ occurredAt: new Date(start), ignoredOn });
    await createCall({ occurredAt: new Date(start), eventBookingIds: [event] });

    const found: string[] = [];
    const pageSizes: number[] = [];
    let cursor: string | null = null;

    do {
      const response = await getCalls({ state: "untagged", limit: "100", ...(cursor === null ? {} : { cursor }) });

      assertAnswer(response, 200);
      found.push(...response.body.customerInteractions.map(({ id }: Row) => id));
      pageSizes.push(response.body.customerInteractions.length);
      cursor = response.body.pageInfo.nextCursor;
    } while (cursor !== null && pageSizes.length < 4);

    assert.deepEqual(pageSizes, [100, 100, 50]);
    assert.deepEqual(
      found,
      calls
        .sort(
          (left, right) => right.occurredAt.getTime() - left.occurredAt.getTime() || (left.id < right.id ? 1 : -1),
        )
        .map(({ id }) => id),
    );
  });

  it("refuses an unknown state, and one beside a filter that it replaces", async () => {
    for (const state of ["", "TAGGED", "walk-in", "constructor"]) {
      assertAnswer(await getCalls({ state }), 400, { error: "state must be one of untagged, tagged, ignored." });
    }

    for (const filter of [
      { ignored: "true" },
      { ignored: "false" },
      { unlinkedOnly: "true" },
      { unlinkedOnly: "false" },
      { eventBookingId: await createEventBooking("PURSUIT") },
    ] as Query[]) {
      for (const state of states) {
        assertAnswer(await getCalls({ state, ...filter }), 400, {
          error: "state cannot be used together with ignored, unlinkedOnly or eventBookingId.",
        });
      }
    }
  });

  it("leaves the list without a state, and its filters, as they were", async () => {
    const event = await createEventBooking("PURSUIT");
    const walkIn = (await createWalkIn()).id;
    const untagged = await createCall({ occurredAt: new Date("2027-04-14T09:00:00.000Z") });
    const ignored = await createCall({ occurredAt: new Date("2027-04-14T08:00:00.000Z"), ignoredOn });
    const tagged = await createCall({ occurredAt: new Date("2027-04-14T07:00:00.000Z"), eventBookingIds: [event] });

    assert.deepEqual(await readIds({}), [untagged, ignored, tagged, walkIn]);
    assert.deepEqual(await readIds({ unlinkedOnly: "true" }), [untagged, ignored, walkIn]);
    assert.deepEqual(await readIds({ unlinkedOnly: "true", ignored: "false" }), [untagged, walkIn]);
    assert.deepEqual(await readIds({ ignored: "true" }), [ignored]);

    const [row, ...others] = await readRows({ eventBookingId: event });

    assert.deepEqual(others, []);
    assert.deepEqual(row.eventBookingIds, [event]);
    assert.equal("events" in row, false);
  });
});

describe("GET /customer-interactions/counts", () => {
  it("counts what the lists have, missed calls too, and no walk-in", async () => {
    const calls = await createCallsOfEachKind();

    assertAnswer(await getCounts(), 200, { counts: { untagged: 3, tagged: 4, ignored: 2 } });
    assert.deepEqual(await readLists(week), calls);
  });

  it("counts a call with several events once", async () => {
    const events = [await createEventBooking("PURSUIT"), await createEventBooking("CONFIRMED")];

    await withOldLinks(async () => {
      await createCall({ eventBookingIds: events });

      assertAnswer(await getCounts(), 200, { counts: { untagged: 0, tagged: 1, ignored: 0 } });
    });
  });

  it("counts all untagged calls, but only the tagged and ignored ones of these days in India", async () => {
    const eventBookingIds = [await createEventBooking("PURSUIT")];

    for (const occurredAt of [sundayNight, mondayMidnight, new Date("2027-04-20T10:00:00.000Z")]) {
      await createCall({ occurredAt });
      await createCall({ occurredAt, eventBookingIds });
      await createCall({ occurredAt, ignoredOn });
    }

    assertAnswer(await getCounts(week), 200, { counts: { untagged: 3, tagged: 1, ignored: 1 } });
    assertAnswer(await getCounts(nextWeek), 200, { counts: { untagged: 3, tagged: 2, ignored: 2 } });
    assertAnswer(await getCounts({ fromDate: "2027-05-03", toDate: "2027-05-09" }), 200, {
      counts: { untagged: 3, tagged: 0, ignored: 0 },
    });
  });

  it("needs both days, in order", async () => {
    for (const [query, error] of [
      [{ toDate: week.toDate }, "fromDate must be a string."],
      [{ fromDate: week.fromDate }, "toDate must be a string."],
      [{ ...week, toDate: "2027-02-30" }, "toDate must be a valid date in YYYY-MM-DD format."],
      [{ fromDate: week.toDate, toDate: week.fromDate }, "fromDate must be less than or equal to toDate."],
    ] as Array<[Query, string]>) {
      assertAnswer(await getCounts(query), 400, { error });
    }
  });
});

describe("the call lists and their counts", () => {
  it("are open to a Viewer and closed to a Vendor", async () => {
    const vendor = await authenticateAs();
    const me = await api.get("/auth/me").set("Authorization", `Bearer ${vendor}`);
    await prisma.vendorAssignment.create({
      data: {
        user: { connect: { id: me.body.user.id } },
        serviceCategory: { create: { name: "Lighting" } },
      },
    });
    const denied = { error: "You are not authorized to perform this action." };

    for (const state of states) {
      assertAnswer(await getCalls({ state }), 200);
      assertAnswer(await getCalls({ state }, vendor), 403, denied);
    }

    assertAnswer(await getCounts(), 200);
    assertAnswer(await getCounts(week, vendor), 403, denied);
  });
});
