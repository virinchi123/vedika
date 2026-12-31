import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { beforeEach, describe, it } from "node:test";

import pg from "pg";

import { databaseConfig } from "../src/config/database.js";
import { linkEvent } from "../src/customer-interaction/event-link.js";
import { prisma } from "../src/lib/prisma.js";
import { assertAnswer, createEventBooking } from "./event-test-utils.js";
import {
  api,
  registerAndAuthenticate,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";
import { createCall, withOldLinks } from "./old-call-links.js";

const alreadyTagged = {
  error: "This call is already tagged to an event. Untag it first.",
  code: "CALL_ALREADY_TAGGED",
};
const missed = { error: "A missed call can't be tagged.", code: "CALL_MISSED" };
const tagged = {
  error: "This call is tagged to an event. Untag it before you ignore it.",
  code: "CALL_TAGGED",
};
const severalEvents = { error: "A call can belong to one event only." };
const ignoredOn = new Date("2027-04-13T09:00:00.000Z");

setupIntegrationTestLifecycle();

let accessToken: string;

beforeEach(async () => {
  accessToken = await registerAndAuthenticate();
});

const send = (method: "get" | "post" | "put" | "patch" | "delete", path: string, body?: object) =>
  api[method](`/customer-interactions${path}`).set("Authorization", `Bearer ${accessToken}`).send(body);

const tag = (callId: string, eventBookingId: string) => send("put", `/${callId}/event-bookings/${eventBookingId}`);
const untag = (callId: string, eventBookingId: string) =>
  send("delete", `/${callId}/event-bookings/${eventBookingId}`);
const replace = (callId: string, eventBookingIds: string[]) =>
  send("patch", `/${callId}/event-bookings`, { eventBookingIds });
const ignore = (callId: string) => send("patch", `/${callId}/ignore`, { ignored: true });
const callDetails = { interactionType: "PHONE_IN", occurredAt: "2027-04-12T10:00:00.000Z" };
const edit = (callId: string, eventBookingIds: string[], details: object = {}) =>
  send("put", `/${callId}`, { ...callDetails, eventBookingIds, ...details });

const readCall = async (id: string) => {
  const call = await prisma.customerInteraction.findUniqueOrThrow({
    where: { id },
    select: { ignoredOn: true, eventBookings: { select: { id: true }, orderBy: { id: "asc" } } },
  });

  return { ignoredOn: call.ignoredOn, eventBookingIds: call.eventBookings.map((event) => event.id) };
};

const createEvents = async (count: number): Promise<string[]> => {
  const ids: string[] = [];

  for (let created = 0; created < count; created += 1) {
    ids.push(await createEventBooking("PURSUIT"));
  }

  return ids.sort();
};

describe("tagging a call to an event", () => {
  it("answers the call as GET does, also when it is tagged to that event already", async () => {
    const [event] = await createEvents(1);
    const call = await createCall();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await tag(call, event!);

      assertAnswer(response, 200, (await send("get", `/${call}`)).body);
      assert.deepEqual(response.body.customerInteraction.eventBookingIds, [event]);
    }
  });

  it("refuses a second event, whichever way it is sent", async () => {
    const [event, other] = await createEvents(2);
    const call = await createCall({ eventBookingIds: [event!] });

    for (const response of [
      await tag(call, other!),
      await replace(call, [other!]),
      await replace(call, [event!, other!]),
      await edit(call, [other!]),
      await edit(call, [event!, other!]),
    ]) {
      assertAnswer(response, 409, alreadyTagged);
    }

    assert.deepEqual((await readCall(call)).eventBookingIds, [event]);
  });

  it("refuses several events for a call that has none", async () => {
    const events = await createEvents(2);
    const call = await createCall();

    assertAnswer(await send("post", "", { ...callDetails, eventBookingIds: events }), 400, severalEvents);
    assertAnswer(await replace(call, events), 400, severalEvents);
    assertAnswer(await edit(call, events), 400, severalEvents);

    assert.deepEqual((await readCall(call)).eventBookingIds, []);
    assert.equal(await prisma.customerInteraction.count(), 1);
  });

  it("refuses a missed call, whichever way it is sent", async () => {
    const [event] = await createEvents(1);
    const call = await createCall({ interactionType: "MISSED_CALL" });
    const incomingCall = await createCall();
    const missedCall = { interactionType: "MISSED_CALL" };

    for (const response of [
      await tag(call, event!),
      await replace(call, [event!]),
      await edit(call, [event!], missedCall),
      await edit(incomingCall, [event!], missedCall),
      await send("post", "", { ...callDetails, ...missedCall, eventBookingIds: [event] }),
    ]) {
      assertAnswer(response, 409, missed);
    }

    assert.deepEqual((await readCall(call)).eventBookingIds, []);
    assert.deepEqual((await readCall(incomingCall)).eventBookingIds, []);
    assert.equal(await prisma.customerInteraction.count(), 2);
  });

  it("keeps the event that a missed call has already", async () => {
    const [event] = await createEvents(1);
    const call = await createCall({ interactionType: "MISSED_CALL", eventBookingIds: [event!] });

    assertAnswer(await tag(call, event!), 200);
    assertAnswer(await replace(call, [event!]), 200);
    assertAnswer(await edit(call, [event!], { interactionType: "MISSED_CALL" }), 200);

    assert.deepEqual((await readCall(call)).eventBookingIds, [event]);
  });

  it("ends the ignoring, whichever way it is sent", async () => {
    const [event] = await createEvents(1);

    for (const send of [
      (call: string) => tag(call, event!),
      (call: string) => replace(call, [event!]),
      (call: string) => edit(call, [event!]),
    ]) {
      const call = await createCall({ ignoredOn });

      assertAnswer(await send(call), 200);
      assert.deepEqual(await readCall(call), { ignoredOn: null, eventBookingIds: [event] });
    }
  });

  it("answers 404 for an unknown call or event", async () => {
    const [event] = await createEvents(1);
    const call = await createCall();
    const taggedCall = await createCall({ eventBookingIds: [event!] });

    assertAnswer(await tag(crypto.randomUUID(), event!), 404, { error: "Customer interaction not found." });
    assertAnswer(await tag(call, crypto.randomUUID()), 404, { error: "Event booking not found." });
    assertAnswer(await tag(taggedCall, crypto.randomUUID()), 404, { error: "Event booking not found." });
  });

  it("leaves the event's updatedAt alone", async () => {
    const [event] = await createEvents(1);
    const readUpdatedAt = async () => (await prisma.eventBooking.findUniqueOrThrow({ where: { id: event } })).updatedAt;
    const before = await readUpdatedAt();

    assertAnswer(await tag(await createCall(), event!), 200);
    assertAnswer(await replace(await createCall(), [event!]), 200);
    assertAnswer(await edit(await createCall(), [event!]), 200);
    assertAnswer(await send("post", "", { ...callDetails, eventBookingIds: [event] }), 201);

    assert.deepEqual(await readUpdatedAt(), before);
  });
});

describe("ignoring a call", () => {
  it("is refused while the call is tagged", async () => {
    const [event] = await createEvents(1);
    const call = await createCall({ eventBookingIds: [event!] });

    assertAnswer(await ignore(call), 409, tagged);
    assert.deepEqual(await readCall(call), { ignoredOn: null, eventBookingIds: [event] });
  });

  it("can be done twice, and ended", async () => {
    const call = await createCall();

    assertAnswer(await ignore(call), 200);
    assertAnswer(await ignore(call), 200);
    assert.notEqual((await readCall(call)).ignoredOn, null);

    assertAnswer(await send("patch", `/${call}/ignore`, { ignored: false }), 200);
    assert.equal((await readCall(call)).ignoredOn, null);
  });
});

describe("two people changing one call at once", () => {
  const lockStatement = 'SELECT "id" FROM "CustomerInteraction"';

  // The requests reach the call in this order, and none is answered before all of them wait for it.
  const sendAtOnce = async (call: string, requests: Array<() => ReturnType<typeof tag>>) => {
    const pending: Array<Promise<Awaited<ReturnType<typeof tag>>>> = [];

    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "CustomerInteraction" WHERE "id" = ${call} FOR UPDATE`;

      for (const request of requests) {
        pending.push(Promise.resolve(request()));
        await waitForBlockedStatement(lockStatement, pending.length);
      }
    });

    return Promise.all(pending);
  };

  const sendTenTags = async () => {
    const events = await createEvents(2);
    const call = await createCall();
    const responses = await Promise.all(Array.from({ length: 10 }, (_, index) => tag(call, events[index % 2]!)));
    const { eventBookingIds } = await readCall(call);

    assert.equal(eventBookingIds.length, 1);
    responses.forEach((response, index) =>
      events[index % 2] === eventBookingIds[0]
        ? assertAnswer(response, 200)
        : assertAnswer(response, 409, alreadyTagged),
    );
  };

  it("leaves one link after ten requests for two events", sendTenTags);

  it("leaves one link without the index too", () => withOldLinks(sendTenTags));

  it("lets one of a tag and a PATCH win", async () => {
    const [event, other] = await createEvents(2);
    const call = await createCall();
    const [first, second] = await sendAtOnce(call, [() => tag(call, event!), () => replace(call, [other!])]);

    assertAnswer(first!, 200);
    assertAnswer(second!, 409, alreadyTagged);
    assert.deepEqual((await readCall(call)).eventBookingIds, [event]);
  });

  it("refuses to ignore a call that was tagged a moment before", async () => {
    const [event] = await createEvents(1);
    const call = await createCall();
    const [first, second] = await sendAtOnce(call, [() => tag(call, event!), () => ignore(call)]);

    assertAnswer(first!, 200);
    assertAnswer(second!, 409, tagged);
    assert.deepEqual(await readCall(call), { ignoredOn: null, eventBookingIds: [event] });
  });

  it("ends the ignoring of a call that was ignored a moment before it is tagged", async () => {
    const [event] = await createEvents(1);
    const call = await createCall();
    const [first, second] = await sendAtOnce(call, [() => ignore(call), () => tag(call, event!)]);

    assertAnswer(first!, 200);
    assertAnswer(second!, 200);
    assert.deepEqual(await readCall(call), { ignoredOn: null, eventBookingIds: [event] });
  });

  it("has the index refuse a link that the check on the call let through", async () => {
    const [event, other] = await createEvents(2);
    const call = await createCall({ eventBookingIds: [event!] });
    const outdated = { id: call, interactionType: "PHONE_IN", ignoredOn: null, eventBookingIds: [] } as const;

    await assert.rejects(
      prisma.$transaction((tx) => linkEvent(tx, { ...outdated, eventBookingIds: [] }, other!)),
      { statusCode: 409, code: "CALL_ALREADY_TAGGED" },
    );
    assert.deepEqual((await readCall(call)).eventBookingIds, [event]);
  });
});

describe("a call from before with several events", () => {
  it("keeps them, or fewer of them, when it is edited, and gets no new one", () =>
    withOldLinks(async () => {
      const [event, other, third] = await createEvents(3);
      const call = await createCall({ eventBookingIds: [event!, other!] });

      assertAnswer(await edit(call, [event!, other!]), 200);
      assertAnswer(await tag(call, other!), 200);
      assert.deepEqual((await readCall(call)).eventBookingIds, [event, other]);

      for (const response of [
        await tag(call, third!),
        await replace(call, [event!, other!, third!]),
        await edit(call, [event!, third!]),
      ]) {
        assertAnswer(response, 409, alreadyTagged);
      }

      assert.deepEqual((await readCall(call)).eventBookingIds, [event, other]);

      assertAnswer(await edit(call, [other!]), 200);
      assert.deepEqual((await readCall(call)).eventBookingIds, [other]);

      assertAnswer(await replace(call, []), 200);
      assert.deepEqual((await readCall(call)).eventBookingIds, []);
    }));

  it("is untagged from one event at a time, and stays ignored until the last", () =>
    withOldLinks(async () => {
      const [event, other] = await createEvents(2);
      const call = await createCall({ ignoredOn, eventBookingIds: [event!, other!] });

      assertAnswer(await untag(call, event!), 204);
      assert.deepEqual(await readCall(call), { ignoredOn, eventBookingIds: [other] });

      assertAnswer(await untag(call, other!), 204);
      assert.deepEqual(await readCall(call), { ignoredOn: null, eventBookingIds: [] });
    }));
});

describe("a call from before that is both ignored and tagged", () => {
  it("is neither once its last event is off, whichever way that is sent", async () => {
    const [event] = await createEvents(1);

    for (const [send, status] of [
      [(call: string) => untag(call, event!), 204],
      [(call: string) => replace(call, []), 200],
      [(call: string) => edit(call, []), 200],
    ] as const) {
      const call = await createCall({ ignoredOn, eventBookingIds: [event!] });

      assertAnswer(await send(call), status);
      assert.deepEqual(await readCall(call), { ignoredOn: null, eventBookingIds: [] });
    }
  });

  it("stays ignored when an event is taken off that it doesn't have", async () => {
    const [event, other] = await createEvents(2);
    const call = await createCall({ ignoredOn, eventBookingIds: [event!] });
    const untaggedCall = await createCall({ ignoredOn });

    assertAnswer(await untag(call, other!), 204);
    assertAnswer(await untag(untaggedCall, event!), 204);

    assert.deepEqual(await readCall(call), { ignoredOn, eventBookingIds: [event] });
    assert.deepEqual(await readCall(untaggedCall), { ignoredOn, eventBookingIds: [] });
  });
});

describe("the migration for one event per call", () => {
  it("makes the index only when no call has several events, and never stops", () =>
    withOldLinks(async () => {
      const migration = await readFile(
        new URL("../prisma/migrations/20270108090000_one_event_per_call/migration.sql", import.meta.url),
        "utf8",
      );
      const client = new pg.Client({ connectionString: databaseConfig.connectionUrl });
      const notices: Array<string | undefined> = [];
      const hasIndex = async () =>
        (await client.query(`SELECT to_regclass('"CustomerInteraction_one_event_key"') IS NOT NULL AS "found"`)).rows[0]
          .found;
      const [event, other] = await createEvents(2);
      const call = await createCall({ eventBookingIds: [event!, other!] });
      await createCall({ eventBookingIds: [event!] });

      client.on("notice", ({ message }) => notices.push(message));
      await client.connect();

      try {
        await client.query(migration);

        assert.equal(await hasIndex(), false);
        assert.deepEqual(notices, ["Calls with several events: 1. The index is not made."]);
        assert.deepEqual((await readCall(call)).eventBookingIds, [event, other]);

        await untag(call, other!);
        await client.query(migration);

        assert.equal(await hasIndex(), true);
        assert.equal(notices.length, 1);
        await assert.rejects(
          client.query(`INSERT INTO "_CustomerInteractionToEventBooking" ("A", "B") VALUES ($1, $2)`, [call, other]),
          { constraint: "CustomerInteraction_one_event_key" },
        );
      } finally {
        await client.end();
      }
    }));
});
