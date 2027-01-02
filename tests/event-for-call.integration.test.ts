import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { prisma } from "../src/lib/prisma.js";
import {
  assertAnswer,
  createEventBooking,
  createStatus,
  createType,
  dayAfter,
  readFollowups,
} from "./event-test-utils.js";
import {
  api,
  authenticateAs,
  registerAndAuthenticate,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";
import { createCall } from "./old-call-links.js";

const alreadyTagged = {
  error: "This call is already tagged to an event. Untag it first.",
  code: "CALL_ALREADY_TAGGED",
};
const usedForAnotherCall = {
  error: "This request was already used for another call.",
  code: "REQUEST_ID_USED",
};

setupIntegrationTestLifecycle();

let accessToken: string;
let event: Record<string, unknown>;

beforeEach(async () => {
  accessToken = await registerAndAuthenticate();
  event = {
    requestId: crypto.randomUUID(),
    eventStatusId: await createStatus("PURSUIT"),
    eventTypeId: await createType(),
    bookingStart: "2027-04-20T10:00:00.000Z",
    bookingEnd: "2027-04-20T12:00:00.000Z",
    muhurat: "2027-04-20T10:30:00.000Z",
    customerName: "Priya Sharma",
    phoneNumber1: "9876543210",
    phoneNumber2: null,
    phoneNumber3: null,
    referredBy: null,
  };
});

const send = (method: "get" | "post" | "put" | "delete", path: string, body?: object) =>
  api[method](path).set("Authorization", `Bearer ${accessToken}`).send(body);
const create = (callId: string, changes: object = {}) =>
  send("post", `/customer-interactions/${callId}/event`, { ...event, ...changes });
const untag = (callId: string, eventBookingId: string) =>
  send("delete", `/customer-interactions/${callId}/event-bookings/${eventBookingId}`);

type Answer = Awaited<ReturnType<typeof create>>;

const readCall = async (id: string) => {
  const { ignoredOn, eventBookings } = await prisma.customerInteraction.findUniqueOrThrow({
    where: { id },
    select: { ignoredOn: true, eventBookings: { select: { id: true } } },
  });

  return { ignoredOn, eventBookingIds: eventBookings.map((each) => each.id) };
};

const countCreated = async () => ({
  events: await prisma.eventBooking.count(),
  followups: await prisma.followup.count(),
  services: await prisma.service.count(),
});

const nothing = { events: 0, followups: 0, services: 0 };
const oneEvent = { events: 1, followups: 1, services: 0 };

const byStatus = (answers: Answer[], status: number) => answers.filter((answer) => answer.status === status);

describe("creating an event for a call", () => {
  it("makes the event, its services and its first follow-up, and tags the call", async () => {
    const call = await createCall();
    const vendor = await prisma.serviceProvider.create({ data: { name: "Lights", commissionRate: 10 } });
    const response = await create(call, { serviceProviderIds: [vendor.id] });

    assertAnswer(response, 201);

    const { eventBooking, customerInteraction } = response.body;
    const { requestId, ...details } = event;
    const { id, createdAt, updatedAt, ...answered } = eventBooking;

    assert.deepEqual(Object.keys(response.body).sort(), ["customerInteraction", "eventBooking"]);
    assert.deepEqual(answered, { ...details, mode: "PHONE_IN" });
    assert.deepEqual({ customerInteraction }, (await send("get", `/customer-interactions/${call}`)).body);
    assert.deepEqual(await readCall(call), { ignoredOn: null, eventBookingIds: [id] });
    assert.deepEqual(await readFollowups(id), [`1 ${dayAfter(new Date(createdAt), 1)}`]);
    assert.deepEqual(await countCreated(), { events: 1, followups: 1, services: 1 });

    const stored = (await send("get", `/event-bookings/${id}`)).body.eventBooking;

    assert.deepEqual(stored.serviceProviderIds, [vendor.id]);
    assert.equal(stored.updatedAt, updatedAt);
    assert.equal("requestId" in stored || "requestCallId" in stored, false);
  });

  it("takes the mode from the call, not from the body", async () => {
    const outgoing = await create(await createCall({ interactionType: "PHONE_OUT" }), { mode: "WALK_IN" });
    const incoming = await create(await createCall(), { mode: "PHONE_OUT", requestId: crypto.randomUUID() });

    assert.equal(outgoing.body.eventBooking.mode, "PHONE_OUT");
    assert.equal(incoming.body.eventBooking.mode, "PHONE_IN");
  });

  it("ends the ignoring of the call", async () => {
    const call = await createCall({ ignoredOn: new Date("2027-04-13T09:00:00.000Z") });
    const response = await create(call);

    assertAnswer(response, 201);
    assert.equal(response.body.customerInteraction.ignoredOn, null);
    assert.deepEqual(await readCall(call), { ignoredOn: null, eventBookingIds: [response.body.eventBooking.id] });
  });

  it("makes nothing when it refuses", async () => {
    const call = await createCall();
    const missedCall = await createCall({ interactionType: "MISSED_CALL" });
    const walkIn = (
      await prisma.customerInteraction.create({
        data: { interactionType: "WALK_IN", occurredAt: new Date("2027-04-12T10:00:00.000Z") },
      })
    ).id;
    const disabledType = await createType(false);
    const disabledStatus = await createStatus("PURSUIT", { enabled: false });
    const confirmedStatus = await createStatus("CONFIRMED");
    const noMuhurat = "Choose the muhurat date and time.";
    const wrongOrder = "The booking end must be after the start.";

    for (const [answer, status, body] of [
      [await create(crypto.randomUUID()), 404, { error: "Customer interaction not found." }],
      [await create(walkIn), 400, { error: "Only a call can be tagged here." }],
      [await create(missedCall), 409, { error: "A missed call can't be tagged.", code: "CALL_MISSED" }],
      [await create(call, { muhurat: undefined }), 400, { error: noMuhurat }],
      [await create(call, { muhurat: null }), 400, { error: noMuhurat }],
      [await create(call, { muhurat: " " }), 400, { error: noMuhurat }],
      [await create(call, { bookingEnd: event.bookingStart }), 400, { error: wrongOrder }],
      [await create(call, { bookingEnd: "2027-04-20T09:00:00.000Z" }), 400, { error: wrongOrder }],
      [await create(call, { customerName: " " }), 400, { error: "customerName is required." }],
      [
        await create(call, { eventTypeId: disabledType }),
        400,
        { error: "This event type is disabled. Choose another." },
      ],
      [
        await create(call, { eventStatusId: disabledStatus }),
        400,
        { error: "This event status is disabled. Choose another." },
      ],
      [
        await create(call, { eventStatusId: confirmedStatus }),
        400,
        { error: "New events must start with a Pursuit status." },
      ],
      [
        await create(call, { serviceProviderIds: [crypto.randomUUID()] }),
        404,
        { error: "Service provider not found." },
      ],
    ] as const) {
      assertAnswer(answer, status, body);
    }

    assert.deepEqual(await countCreated(), nothing);
    assert.deepEqual((await readCall(call)).eventBookingIds, []);
  });

  it("needs a request id that is a UUID", async () => {
    const call = await createCall();

    for (const requestId of [undefined, null, 7, "", "request-1", `${crypto.randomUUID()}0`]) {
      assertAnswer(await create(call, { requestId }), 400, { error: "requestId must be a UUID." });
    }

    assert.deepEqual(await countCreated(), nothing);
  });

  it("refuses a call that is tagged, before it looks at the event", async () => {
    const other = await createEventBooking("PURSUIT");
    const call = await createCall({ eventBookingIds: [other] });

    assertAnswer(await create(call), 409, alreadyTagged);
    assertAnswer(await create(call, { muhurat: null }), 409, alreadyTagged);

    assert.deepEqual(await countCreated(), { ...nothing, events: 1 });
    assert.deepEqual((await readCall(call)).eventBookingIds, [other]);
  });

  it("is refused for a Viewer", async () => {
    const call = await createCall();
    accessToken = await authenticateAs("VIEWER");

    assertAnswer(await create(call), 403, { error: "You are not authorized to perform this action." });
    assert.deepEqual(await countCreated(), nothing);
  });
});

describe("sending the same request again", () => {
  it("answers 200 with the stored event and changes nothing", async () => {
    const call = await createCall();
    const first = await create(call);

    assertAnswer(first, 201);
    // A repeat only looks the event up, so what was allowed at first doesn't have to be allowed now.
    await prisma.eventType.updateMany({ data: { enabled: false } });

    assertAnswer(await create(call), 200, first.body);
    assertAnswer(await create(call, { customerName: "Ananya Rao", muhurat: null }), 200, first.body);
    assertAnswer(await create(call, { requestId: String(event.requestId).toUpperCase() }), 200, first.body);
    assert.deepEqual(await countCreated(), oneEvent);
  });

  it("doesn't tag the call again after it was untagged", async () => {
    const call = await createCall();
    const { eventBooking } = (await create(call)).body;

    assertAnswer(await untag(call, eventBooking.id), 204);

    const repeat = await create(call);

    assertAnswer(repeat, 200);
    assert.deepEqual(repeat.body.eventBooking, eventBooking);
    assert.deepEqual(repeat.body.customerInteraction.eventBookingIds, []);
    assert.deepEqual((await readCall(call)).eventBookingIds, []);
    assert.deepEqual(await countCreated(), oneEvent);
  });

  it("leaves the call with the event that it was tagged to since", async () => {
    const call = await createCall();
    const { eventBooking } = (await create(call)).body;
    const other = await createEventBooking("PURSUIT");

    assertAnswer(await untag(call, eventBooking.id), 204);
    assertAnswer(await send("put", `/customer-interactions/${call}/event-bookings/${other}`), 200);

    const repeat = await create(call);

    assertAnswer(repeat, 200);
    assert.equal(repeat.body.eventBooking.id, eventBooking.id);
    assert.deepEqual(repeat.body.customerInteraction.eventBookingIds, [other]);
    assert.deepEqual((await readCall(call)).eventBookingIds, [other]);
  });

  it("refuses it for another call, also for one that is tagged", async () => {
    const call = await createCall();
    const other = await createCall();
    const { eventBooking } = (await create(call)).body;
    const tagged = await createCall({ eventBookingIds: [eventBooking.id] });

    assertAnswer(await create(other), 409, usedForAnotherCall);
    assertAnswer(await create(tagged), 409, usedForAnotherCall);

    assert.deepEqual((await readCall(other)).eventBookingIds, []);
    assert.deepEqual(await countCreated(), oneEvent);
  });
});

describe("several requests at once", () => {
  it("makes one event out of five equal ones", async () => {
    const call = await createCall();
    const answers = await Promise.all(Array.from({ length: 5 }, () => create(call)));
    const [created] = byStatus(answers, 201);

    assert.equal(byStatus(answers, 201).length, 1);
    assert.equal(byStatus(answers, 200).length, 4);
    answers.forEach((answer) => assert.deepEqual(answer.body, created!.body));
    assert.deepEqual(await countCreated(), oneEvent);
  });

  it("lets one of two people create an event for the call", async () => {
    const call = await createCall();
    const answers = await Promise.all([create(call), create(call, { requestId: crypto.randomUUID() })]);
    const [created] = byStatus(answers, 201);
    const [refused] = byStatus(answers, 409);

    assertAnswer(refused!, 409, alreadyTagged);
    assert.deepEqual((await readCall(call)).eventBookingIds, [created!.body.eventBooking.id]);
    assert.deepEqual(await countCreated(), oneEvent);
  });

  it("refuses a request id that another call uses at the same moment", async () => {
    const call = await createCall();
    const other = await createCall();
    let answer: Promise<Answer> | undefined;

    // Neither request finds the id, so only the unique index stops the second one.
    await prisma.$transaction(async (tx) => {
      await tx.eventBooking.create({
        data: {
          mode: "PHONE_IN",
          eventStatusId: String(event.eventStatusId),
          eventTypeId: String(event.eventTypeId),
          bookingStart: new Date("2027-04-20T10:00:00.000Z"),
          bookingEnd: new Date("2027-04-20T12:00:00.000Z"),
          customerName: "Ananya Rao",
          phoneNumber1: "9876543210",
          requestId: String(event.requestId),
          requestCallId: other,
        },
      });
      answer = Promise.resolve(create(call));
      await waitForBlockedStatement('INSERT INTO "public"."EventBooking"');
    });

    assertAnswer(await answer!, 409, usedForAnotherCall);
    assert.deepEqual((await readCall(call)).eventBookingIds, []);
    assert.deepEqual(await countCreated(), { ...nothing, events: 1 });
  });
});

describe("creating an event without a call", () => {
  it("still takes the mode of the body and needs no muhurat", async () => {
    const { requestId, muhurat, ...details } = event;
    const response = await send("post", "/event-bookings", { ...details, mode: "WALK_IN" });

    assertAnswer(response, 201);
    assert.equal(response.body.eventBooking.mode, "WALK_IN");
    assert.equal(response.body.eventBooking.muhurat, null);
    assertAnswer(await send("post", "/event-bookings", details), 400, { error: "mode must be a string." });
    assert.deepEqual(await countCreated(), oneEvent);
  });
});
