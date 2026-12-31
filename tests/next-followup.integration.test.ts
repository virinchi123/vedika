import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { setNextFollowup } from "../src/followup/next-followup.js";
import type { EventStatusType } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import {
  api,
  authenticateAs,
  bookable,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

const lockEvent = 'SELECT "eventStatusId", "eventTypeId" FROM "EventBooking"';
const alreadyDone = { error: "Someone else has already followed up on this event." };
const dayInMs = 24 * 60 * 60 * 1000;

// The day in India, this many days after a time.
const dayAfter = (time: Date | number, days: number): string =>
  new Date(Number(time) + 5.5 * 60 * 60 * 1000 + days * dayInMs).toISOString().slice(0, 10);

const send = async (method: "get" | "post" | "patch" | "delete", url: string, accessToken: string, body?: object) =>
  api[method](url).set("Authorization", `Bearer ${accessToken}`).send(body);

type Response = Awaited<ReturnType<typeof send>>;

const assertAnswer = ({ status, body, text }: Response, expectedStatus: number, expectedBody?: object) => {
  assert.equal(status, expectedStatus, text);

  if (expectedBody !== undefined) {
    assert.deepEqual(body, expectedBody);
  }
};

const createStatus = async (type: EventStatusType, enabled = true): Promise<string> =>
  (await prisma.eventStatus.create({ data: { name: `${type} ${crypto.randomUUID()}`, type, enabled } })).id;

const createEvent = async (statusType: EventStatusType = "PURSUIT", createdAt = new Date()): Promise<string> => {
  const eventType = await prisma.eventType.create({ data: { name: `Type ${crypto.randomUUID()}` } });
  const { id } = await prisma.eventBooking.create({
    data: {
      createdAt,
      updatedAt: createdAt,
      mode: "PHONE_IN",
      eventStatusId: await createStatus(statusType),
      eventTypeId: eventType.id,
      bookingStart: new Date("2027-04-20T10:00:00.000Z"),
      bookingEnd: new Date("2027-04-20T12:00:00.000Z"),
      customerName: "Priya Sharma",
      phoneNumber1: "9876543210",
    },
  });

  return id;
};

const createFollowup = async (
  eventBookingId: string,
  day: string,
  {
    number = null,
    completedAt = null,
    createdAt = new Date(),
  }: { number?: number | null; completedAt?: Date | null; createdAt?: Date } = {},
): Promise<string> =>
  (
    await prisma.followup.create({
      data: { type: "BOOKING", eventBookingId, dueDate: new Date(day), number, completedAt, createdAt },
    })
  ).id;

const readFollowups = async (eventBookingId: string) =>
  (await prisma.followup.findMany({ where: { eventBookingId }, orderBy: [{ dueDate: "asc" }, { id: "asc" }] })).map(
    ({ number, dueDate, completedAt }) =>
      `${number} ${dueDate.toISOString().replace("T00:00:00.000Z", "")}${completedAt === null ? "" : " done"}`,
  );

const readEvent = (id: string) => prisma.eventBooking.findUniqueOrThrow({ where: { id }, include: { followups: true } });

const readNext = async (accessToken: string, id: string) => {
  const response = await send("get", `/event-bookings/${id}`, accessToken);
  assertAnswer(response, 200);
  assert.equal("followups" in response.body.eventBooking, false);

  return response.body.eventBooking.nextFollowup;
};

const markDone = (accessToken: string, id: string, eventStatusId?: string) =>
  send("post", `/followups/${id}/done`, accessToken, eventStatusId === undefined ? undefined : { eventStatusId });

// Runs these requests while someone else holds the event, and lets them go on when all of them wait for it. Each one is
// sent when those before it wait, so they get the event in this order.
const sendWhileEventIsLocked = async (
  eventId: string,
  requests: Array<() => Promise<Response>>,
  change: (tx: Parameters<typeof setNextFollowup>[0]) => Promise<unknown> = async () => undefined,
): Promise<Response[]> => {
  const pending: Array<Promise<Response>> = [];

  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "EventBooking" WHERE "id" = ${eventId} FOR UPDATE`;

    for (const request of requests) {
      pending.push(request());
      await waitForBlockedStatement(lockEvent, pending.length);
    }

    await change(tx);
  });

  return Promise.all(pending);
};

describe("the next follow-up of an event", () => {
  it("is created together with the event, for the next day", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventType = await prisma.eventType.create({ data: { name: "Wedding" } });
    const response = await send("post", "/event-bookings", accessToken, {
      mode: "PHONE_IN",
      eventStatusId: await createStatus("PURSUIT"),
      eventTypeId: eventType.id,
      bookingStart: "2027-04-20T10:00:00.000Z",
      bookingEnd: "2027-04-20T12:00:00.000Z",
      customerName: "Priya Sharma",
      phoneNumber1: "9876543210",
    });
    assertAnswer(response, 201);

    const { id, createdAt } = response.body.eventBooking;
    const dueDate = dayAfter(new Date(createdAt), 1);
    const [followup] = (await readEvent(id)).followups;

    assert.deepEqual(await readFollowups(id), [`1 ${dueDate}`]);
    assert.deepEqual(await readNext(accessToken, id), {
      id: followup!.id,
      number: 1,
      dueDate,
      ruleDate: dueDate,
      isSuggested: false,
    });
  });

  it("is only suggested for an older event without one, whatever its status", async () => {
    const accessToken = await authenticateAs("VIEWER");
    const now = Date.now();

    for (const type of ["PURSUIT", "CONFIRMED", "CLOSED", "CANCELLED", "CLOSED_LOST"] as const) {
      const id = await createEvent(type, new Date(now - 30 * dayInMs));

      assert.deepEqual(await readNext(accessToken, id), {
        id: null,
        number: 1,
        dueDate: dayAfter(now, 0),
        ruleDate: dayAfter(now, -29),
        isSuggested: true,
      });
      assert.deepEqual(await readFollowups(id), []);
    }
  });

  it("is the earliest open one, and one from before there were numbers is number 1", async () => {
    const accessToken = await authenticateAs("VIEWER");
    const eventId = await createEvent();
    await createFollowup(eventId, "2030-01-09");
    const id = await createFollowup(eventId, "2030-01-05");
    const { createdAt } = await readEvent(eventId);
    // Not a follow-up of this event.
    await createFollowup(await createEvent(), "2030-01-01");

    assert.deepEqual(await readNext(accessToken, eventId), {
      id,
      number: 1,
      dueDate: "2030-01-05",
      ruleDate: dayAfter(createdAt, 1),
      isSuggested: false,
    });
  });
});

describe("setNextFollowup", () => {
  const set = (eventId: string, dueDate: string) => prisma.$transaction((tx) => setNextFollowup(tx, eventId, dueDate));

  it("moves the earliest open one in place and deletes the other open ones", async () => {
    const eventId = await createEvent();
    const doneId = await createFollowup(eventId, "2030-01-02", { number: 1, completedAt: new Date() });
    await createFollowup(eventId, "2030-01-09");
    const id = await createFollowup(eventId, "2030-01-05");
    await prisma.followup.update({ where: { id }, data: { description: "Ask about lights" } });
    const otherId = await createFollowup(await createEvent(), "2030-01-01");

    await set(eventId, "2030-01-12");

    assert.deepEqual(await readFollowups(eventId), ["1 2030-01-02 done", "2 2030-01-12"]);
    const { followups } = await readEvent(eventId);
    assert.deepEqual(followups.map((followup) => followup.id).sort(), [doneId, id].sort());
    assert.equal(followups.find((followup) => followup.id === id)!.description, "Ask about lights");
    assert.ok(await prisma.followup.findUnique({ where: { id: otherId } }));
  });

  it("creates one when none is open", async () => {
    const eventId = await createEvent();
    await createFollowup(eventId, "2030-01-02", { number: 1, completedAt: new Date() });

    await set(eventId, "2030-01-12");

    assert.deepEqual(await readFollowups(eventId), ["1 2030-01-02 done", "2 2030-01-12"]);
  });
});

describe("marking a follow-up done", () => {
  it("creates the next one, two clear days after the day that was chosen", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventId = await createEvent();
    const id = await createFollowup(eventId, "2029-12-28");
    await prisma.$transaction((tx) => setNextFollowup(tx, eventId, "2030-01-05"));
    const before = await readEvent(eventId);

    const response = await markDone(accessToken, id);

    assertAnswer(response, 200, (await send("get", `/event-bookings/${eventId}`, accessToken)).body);
    assert.deepEqual(await readFollowups(eventId), ["1 2030-01-05 done", "2 2030-01-08"]);
    const after = await readEvent(eventId);
    assert.equal(response.body.eventBooking.nextFollowup.id, after.followups.find((each) => each.id !== id)!.id);
    assert.equal(after.eventStatusId, before.eventStatusId);
    assert.ok(after.updatedAt > before.updatedAt);

    assertAnswer(await markDone(accessToken, response.body.eventBooking.nextFollowup.id), 200);
    assert.deepEqual(await readFollowups(eventId), ["1 2030-01-05 done", "2 2030-01-08 done", "3 2030-01-11"]);
  });

  it("creates the next one for today when its day has passed", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventId = await createEvent();
    const now = Date.now();

    assertAnswer(await markDone(accessToken, await createFollowup(eventId, "2026-04-22")), 200);
    assert.deepEqual(await readFollowups(eventId), ["1 2026-04-22 done", `2 ${dayAfter(now, 0)}`]);
  });

  for (const [from, to, hasNext] of [
    ["PURSUIT", "CONFIRMED", true],
    ["PURSUIT", "CLOSED_LOST", false],
    ["CONFIRMED", "CANCELLED", false],
    ["CONFIRMED", "CLOSED", false],
  ] as const) {
    it(`moves the event from ${from} to ${to} and creates ${hasNext ? "the next one" : "none"}`, async () => {
      const accessToken = await authenticateAs("MANAGER");
      const eventId = await createEvent(from);
      await bookable(eventId);
      const eventStatusId = await createStatus(to);

      const response = await markDone(accessToken, await createFollowup(eventId, "2030-01-05"), eventStatusId);

      assertAnswer(response, 200);
      assert.equal(response.body.eventBooking.eventStatusId, eventStatusId);
      assert.equal(response.body.eventBooking.nextFollowup.isSuggested, !hasNext);
      assert.deepEqual(await readFollowups(eventId), ["1 2030-01-05 done", ...(hasNext ? ["2 2030-01-08"] : [])]);
    });
  }

  it("creates none for an event that was already closed", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventId = await createEvent("CLOSED");

    assertAnswer(await markDone(accessToken, await createFollowup(eventId, "2030-01-05")), 200);
    assert.deepEqual(await readFollowups(eventId), ["1 2030-01-05 done"]);
  });

  it("creates none while another one is open, which then is the next", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventId = await createEvent();
    const id = await createFollowup(eventId, "2030-01-05");
    const laterId = await createFollowup(eventId, "2030-01-20");

    const response = await markDone(accessToken, id);

    assertAnswer(response, 200);
    assert.deepEqual(response.body.eventBooking.nextFollowup, {
      id: laterId,
      number: 2,
      dueDate: "2030-01-20",
      ruleDate: "2030-01-08",
      isSuggested: false,
    });
    assert.deepEqual(await readFollowups(eventId), ["1 2030-01-05 done", "2 2030-01-20"]);
  });

  it("changes nothing when the new status is refused", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventId = await createEvent();
    const id = await createFollowup(eventId, "2030-01-05");
    const before = await readEvent(eventId);

    for (const [eventStatusId, status, body] of [
      [
        await createStatus("CONFIRMED"),
        409,
        { error: "Choose at least one service category before booking this event.", code: "SERVICES_INCOMPLETE" },
      ],
      [await createStatus("CLOSED"), 409, { error: "An event can't move from Pursuit to Closed." }],
      [await createStatus("CLOSED_LOST", false), 409, { error: "This event status is disabled. Choose another." }],
      ["unknown", 404, { error: "Event status not found." }],
    ] as const) {
      assertAnswer(await markDone(accessToken, id, eventStatusId), status, body);
    }

    assertAnswer(await send("post", `/followups/${id}/done`, accessToken, { eventStatusId: null }), 400, {
      error: "eventStatusId must be a string.",
    });
    assert.deepEqual(await readEvent(eventId), before);
  });

  it("changes nothing the second time, and refuses a status that the event doesn't have", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventId = await createEvent();
    await bookable(eventId);
    const id = await createFollowup(eventId, "2030-01-05");
    const eventStatusId = await createStatus("CONFIRMED");
    const first = await markDone(accessToken, id, eventStatusId);
    assertAnswer(first, 200);
    const before = await readEvent(eventId);

    assertAnswer(await markDone(accessToken, id, eventStatusId), 200, first.body);
    assertAnswer(await markDone(accessToken, id), 200, first.body);
    assertAnswer(await markDone(accessToken, id, await createStatus("CANCELLED")), 409, alreadyDone);
    assert.deepEqual(await readEvent(eventId), before);
  });

  it("counts once when two phones do it at the same moment with the same status", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventId = await createEvent();
    await bookable(eventId);
    const id = await createFollowup(eventId, "2030-01-05");
    const eventStatusId = await createStatus("CONFIRMED");

    const [first, second] = await sendWhileEventIsLocked(eventId, [
      () => markDone(accessToken, id, eventStatusId),
      () => markDone(accessToken, id, eventStatusId),
    ]);

    assertAnswer(first!, 200);
    assertAnswer(second!, 200, first!.body);
    assert.deepEqual(await readFollowups(eventId), ["1 2030-01-05 done", "2 2030-01-08"]);
  });

  it("refuses the second of two phones that choose different statuses at the same moment", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventId = await createEvent("CONFIRMED");
    const id = await createFollowup(eventId, "2030-01-05");
    const statusIds = [await createStatus("CLOSED"), await createStatus("CANCELLED")];

    const responses = await sendWhileEventIsLocked(
      eventId,
      statusIds.map((eventStatusId) => () => markDone(accessToken, id, eventStatusId)),
    );

    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
    const saved = responses.findIndex(({ status }) => status === 200);
    assert.deepEqual(responses[1 - saved]!.body, alreadyDone);
    assert.equal((await readEvent(eventId)).eventStatusId, statusIds[saved]);
    assert.deepEqual(await readFollowups(eventId), ["1 2030-01-05 done"]);
  });

  it("answers 404 when the follow-up is unknown, or is deleted meanwhile, alone or with its event", async () => {
    const accessToken = await authenticateAs("MANAGER");
    assertAnswer(await markDone(accessToken, "unknown"), 404, { error: "Followup not found." });

    for (const [error, withEvent] of [
      ["Followup not found.", false],
      ["Event booking not found.", true],
    ] as const) {
      const eventId = await createEvent();
      const id = await createFollowup(eventId, "2030-01-05");

      const [response] = await sendWhileEventIsLocked(eventId, [() => markDone(accessToken, id)], async (tx) => {
        await tx.followup.delete({ where: { id } });

        if (withEvent) {
          await tx.eventBooking.delete({ where: { id: eventId } });
        }
      });

      assertAnswer(response!, 404, { error });
    }

    assert.equal(await prisma.followup.count(), 0);
  });

  it("is refused for a follow-up of a service provider", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const provider = await prisma.serviceProvider.create({ data: { name: "Lamps", commissionRate: 10 } });
    const created = await send("post", "/followups", accessToken, {
      type: "SERVICE",
      dueDate: "2030-01-05",
      serviceProviderId: provider.id,
    });
    assertAnswer(created, 201);
    assert.equal(created.body.followup.number, null);

    assertAnswer(await markDone(accessToken, created.body.followup.id), 400, {
      error: "Only a follow-up of an event can be marked done.",
    });
    assert.equal((await prisma.followup.findFirstOrThrow()).completedAt, null);
  });
});

describe("an app that changes a date with a new follow-up and then deletes the old one", () => {
  const post = (accessToken: string, eventBookingId: string, dueDate: string) =>
    send("post", "/followups", accessToken, { type: "BOOKING", eventBookingId, dueDate });

  it("leaves one open follow-up with the same number, and the next one counts from its day", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventId = await createEvent();
    await createFollowup(eventId, "2030-01-02", { number: 1, completedAt: new Date() });
    const oldId = await createFollowup(eventId, "2030-01-05", { number: 2 });

    const created = await post(accessToken, eventId, "2030-01-10");
    assertAnswer(created, 201);
    assert.equal(created.body.followup.number, 2);
    assertAnswer(await send("delete", `/followups/${oldId}`, accessToken), 204);

    assert.deepEqual(await readFollowups(eventId), ["1 2030-01-02 done", "2 2030-01-10"]);

    assertAnswer(await markDone(accessToken, created.body.followup.id), 200);
    assert.deepEqual(await readFollowups(eventId), ["1 2030-01-02 done", "2 2030-01-10 done", "3 2030-01-13"]);
  });

  it("can still clear the date, and is then shown a suggestion", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventId = await createEvent();
    const id = await createFollowup(eventId, "2030-01-05", { number: 1 });

    assertAnswer(await send("delete", `/followups/${id}`, accessToken), 204);

    const dueDate = dayAfter((await readEvent(eventId)).createdAt, 1);
    assert.deepEqual(await readFollowups(eventId), []);
    assert.deepEqual(await readNext(accessToken, eventId), {
      id: null,
      number: 1,
      dueDate,
      ruleDate: dueDate,
      isSuggested: true,
    });
  });

  it("can't delete one that is done, and is told that it is gone", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventId = await createEvent();
    const id = await createFollowup(eventId, "2030-01-05");
    assertAnswer(await markDone(accessToken, id), 200);
    const before = await readEvent(eventId);

    assertAnswer(await send("delete", `/followups/${id}`, accessToken), 404, { error: "Followup not found." });
    assert.deepEqual(await readEvent(eventId), before);
  });

  it("changes the event with both requests, so that a page loaded before them is out of date", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventId = await createEvent();
    const { updatedAt: loadedAt } = await readEvent(eventId);

    const created = await post(accessToken, eventId, "2030-01-10");
    const { updatedAt: createdAt } = await readEvent(eventId);
    assert.ok(createdAt > loadedAt);

    assertAnswer(await send("delete", `/followups/${created.body.followup.id}`, accessToken), 204);
    assert.ok((await readEvent(eventId)).updatedAt > createdAt);
  });

  it("waits for others who change the event, and answers 404 when they delete it", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventId = await createEvent();
    const id = await createFollowup(eventId, "2030-01-05");

    const [created, deleted] = await sendWhileEventIsLocked(
      eventId,
      [() => post(accessToken, eventId, "2030-01-10"), () => send("delete", `/followups/${id}`, accessToken)],
      async (tx) => {
        await tx.followup.deleteMany({ where: { eventBookingId: eventId } });
        await tx.eventBooking.delete({ where: { id: eventId } });
      },
    );

    assertAnswer(created!, 404, { error: "Event booking not found." });
    assertAnswer(deleted!, 404, { error: "Event booking not found." });
  });
});

describe("follow-ups that are done", () => {
  it("are left out of the lists unless they are asked for", async () => {
    const accessToken = await authenticateAs("VIEWER");
    const eventId = await createEvent();
    // The list is sorted by createdAt, so the two may not be created in the same millisecond.
    const doneId = await createFollowup(eventId, "2030-01-05", {
      number: 1,
      completedAt: new Date(),
      createdAt: new Date("2029-12-01T10:00:00.000Z"),
    });
    const openId = await createFollowup(eventId, "2030-01-08", {
      number: 2,
      createdAt: new Date("2029-12-02T10:00:00.000Z"),
    });
    const list = async (query: string): Promise<Array<{ id: string; number: number; completedAt: string | null }>> => {
      const response = await send("get", `/followups?eventBookingId=${eventId}${query}`, accessToken);
      assertAnswer(response, 200);

      return response.body.followups;
    };
    const listCalendar = async (query: string): Promise<string[]> => {
      const url = `/calendar-events?fromDate=2030-01-01&toDate=2030-01-31${query}`;
      const response = await send("get", url, accessToken);
      assertAnswer(response, 200);

      return response.body.events.map(({ objectId }: { objectId: string }) => objectId);
    };

    for (const query of ["", "&includeDone=false"]) {
      assert.deepEqual((await list(query)).map(({ id }) => id), [openId], query);
      assert.deepEqual(await listCalendar(query), [openId], query);
    }

    const [open, done] = await list("&includeDone=true");
    assert.deepEqual([open!.id, open!.number, open!.completedAt], [openId, 2, null]);
    assert.deepEqual([done!.id, done!.number, typeof done!.completedAt], [doneId, 1, "string"]);
    assert.deepEqual(await listCalendar("&includeDone=true"), [doneId, openId]);

    for (const url of ["/followups?", "/calendar-events?fromDate=2030-01-01&toDate=2030-01-31&"]) {
      assertAnswer(await send("get", `${url}includeDone=1`, accessToken), 400, {
        error: "includeDone must be a boolean.",
      });
    }
  });
});

describe("deleting an event", () => {
  it("deletes its follow-ups, and only those", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventId = await createEvent();
    await createFollowup(eventId, "2030-01-05", { number: 1, completedAt: new Date() });
    await createFollowup(eventId, "2030-01-08", { number: 2 });
    const otherId = await createFollowup(await createEvent(), "2030-01-08");

    assertAnswer(await send("delete", `/event-bookings/${eventId}`, accessToken), 204);

    assert.equal(await prisma.eventBooking.findUnique({ where: { id: eventId } }), null);
    assert.deepEqual((await prisma.followup.findMany()).map(({ id }) => id), [otherId]);
  });

  it("waits for someone who marks its follow-up done, and then deletes the next one too", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventId = await createEvent();
    const id = await createFollowup(eventId, "2030-01-05");

    const [done, deleted] = await sendWhileEventIsLocked(eventId, [
      () => markDone(accessToken, id),
      () => send("delete", `/event-bookings/${eventId}`, accessToken),
    ]);

    assertAnswer(done!, 200);
    assert.equal(done!.body.eventBooking.nextFollowup.isSuggested, false);
    assertAnswer(deleted!, 204);
    assert.equal(await prisma.followup.count(), 0);
  });
});
