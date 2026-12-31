import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import type { CustomerInteractionType, EventStatusType } from "../src/generated/prisma/enums.js";
import { prisma } from "../src/lib/prisma.js";
import { assertAnswer, createEventBooking, createStatus, createType } from "./event-test-utils.js";
import { api, authenticateAs, setupIntegrationTestLifecycle } from "./integration-test-utils.js";
import { createCall, withOldLinks } from "./old-call-links.js";

const caller = "9876543210";
const receiver = "9123456780";
// Early on 13 April in India.
const occurredAt = new Date("2027-04-12T20:00:00.000Z");

setupIntegrationTestLifecycle();

let accessToken: string;

beforeEach(async () => {
  accessToken = await authenticateAs("MANAGER");
});

const getSuggestions = (callId: string, token = accessToken) =>
  api.get(`/customer-interactions/${callId}/event-suggestions`).set("Authorization", `Bearer ${token}`);

const createRecordedCall = async (
  interactionType: Exclude<CustomerInteractionType, "WALK_IN"> = "PHONE_IN",
  eventBookingIds: string[] = [],
): Promise<string> => {
  const customerInteractionId = await createCall({ interactionType, occurredAt, eventBookingIds });

  await prisma.callRecord.create({
    data: {
      id: crypto.randomUUID(),
      occurredAt,
      callerNumber: caller,
      receiverNumber: receiver,
      customerInteractionId,
    },
  });

  return customerInteractionId;
};

const createEventAt = (bookingStart: string, statusType: EventStatusType = "PURSUIT", phoneNumber1 = caller) =>
  createEventBooking(statusType, { bookingStart: new Date(bookingStart), phoneNumber1 });

const readSuggestedIds = async (callId: string): Promise<string[]> => {
  const response = await getSuggestions(callId);

  assertAnswer(response, 200);
  assert.equal(response.body.hasMore, false);

  return response.body.eventCards.map(({ id }: { id: string }) => id);
};

describe("GET /customer-interactions/:id/event-suggestions", () => {
  it("answers a card with what the app shows of an event", async () => {
    const eventStatusId = await createStatus("CONFIRMED", { name: "Booked" });
    const eventTypeId = await createType();
    const eventType = await prisma.eventType.update({
      where: { id: eventTypeId },
      data: { name: "Reception" },
      select: { id: true, name: true },
    });
    const id = await createEventBooking("PURSUIT", { eventStatusId, eventTypeId, customerName: "Priya Sharma" });

    assertAnswer(await getSuggestions(await createRecordedCall()), 200, {
      otherNumber: caller,
      eventCards: [
        {
          id,
          eventType,
          customerName: "Priya Sharma",
          eventStatus: { id: eventStatusId, name: "Booked", type: "CONFIRMED" },
          bookingStart: "2027-04-20T10:00:00.000Z",
          callCount: 0,
        },
      ],
      hasMore: false,
    });
  });

  for (const [interactionType, otherNumber] of [
    ["PHONE_IN", caller],
    ["MISSED_CALL", caller],
    ["PHONE_OUT", receiver],
  ] as const) {
    it(`goes by the other person's number for ${interactionType}`, async () => {
      const eventByNumber = {
        [caller]: await createEventBooking("PURSUIT", { phoneNumber1: caller }),
        [receiver]: await createEventBooking("PURSUIT", { phoneNumber1: receiver }),
      };
      const response = await getSuggestions(await createRecordedCall(interactionType));

      assertAnswer(response, 200);
      assert.equal(response.body.otherNumber, otherNumber);
      assert.deepEqual(
        response.body.eventCards.map(({ id }: { id: string }) => id),
        [eventByNumber[otherNumber]],
      );
    });
  }

  it("finds the number in each of the three fields, however it was typed", async () => {
    const other = "9000000003";
    const events = [
      await createEventBooking("PURSUIT", { phoneNumber1: "+91 98765 43210" }),
      await createEventBooking("PURSUIT", { phoneNumber1: other, phoneNumber2: "+91 98765 43210" }),
      await createEventBooking("PURSUIT", { phoneNumber1: other, phoneNumber3: "+91 98765 43210" }),
      await createEventBooking("PURSUIT", { phoneNumber1: caller, phoneNumber2: "098765-43210" }),
    ];
    await createEventBooking("PURSUIT", { phoneNumber1: other, phoneNumber2: "not known" });

    assert.deepEqual(await readSuggestedIds(await createRecordedCall()), events.sort());
  });

  it("suggests events of every status type", async () => {
    const statusTypes = ["PURSUIT", "CONFIRMED", "CLOSED", "CANCELLED", "CLOSED_LOST"] as const;

    for (const statusType of statusTypes) {
      await createEventBooking(statusType);
    }

    const response = await getSuggestions(await createRecordedCall());

    assertAnswer(response, 200);
    assert.deepEqual(
      response.body.eventCards.map(({ eventStatus }: { eventStatus: { type: string } }) => eventStatus.type).sort(),
      [...statusTypes].sort(),
    );
  });

  it("suggests a closed event only from the first to the last day of the window, as days in India", async () => {
    await prisma.eventMatchSetting.update({ where: { id: 1 }, data: { window: "ONE_WEEK" } });
    const call = await createRecordedCall();
    await createEventAt("2027-04-05T18:29:59.999Z", "CLOSED"); // The end of 5 April.
    const firstDay = await createEventAt("2027-04-05T18:30:00.000Z", "CLOSED");
    const lastDay = await createEventAt("2027-04-20T18:29:59.999Z", "CLOSED");
    await createEventAt("2027-04-20T18:30:00.000Z", "CLOSED"); // The start of 21 April.

    assert.deepEqual(await readSuggestedIds(call), [firstDay, lastDay]);

    await prisma.eventMatchSetting.update({ where: { id: 1 }, data: { window: "TWO_WEEKS" } });

    assert.equal((await readSuggestedIds(call)).length, 4);
  });

  it("suggests an event that isn't closed also when it is two years away", async () => {
    const events: string[] = [];

    for (const statusType of ["PURSUIT", "CONFIRMED", "CANCELLED", "CLOSED_LOST"] as const) {
      events.push(await createEventAt("2029-04-12T10:00:00.000Z", statusType));
    }

    assert.deepEqual(await readSuggestedIds(await createRecordedCall()), events.sort());
  });

  it("puts the nearest event first, whether it is before or after the call", async () => {
    const yearLater = await createEventAt("2028-04-12T20:00:00.000Z");
    const twoDaysBefore = await createEventAt("2027-04-10T20:00:00.000Z");
    const dayLater = await createEventAt("2027-04-13T20:00:00.000Z");
    const monthBefore = await createEventAt("2027-03-12T20:00:00.000Z");
    const threeDaysLater = await createEventAt("2027-04-15T20:00:00.000Z");
    const hourBefore = await createEventAt("2027-04-12T19:00:00.000Z");
    const sameDistance = [
      await createEventAt("2027-04-08T20:00:00.000Z"),
      await createEventAt("2027-04-16T20:00:00.000Z"),
    ].sort();

    assert.deepEqual(await readSuggestedIds(await createRecordedCall()), [
      hourBefore,
      dayLater,
      twoDaysBefore,
      threeDaysLater,
      ...sameDistance,
      monthBefore,
      yearLater,
    ]);
  });

  it("puts the event of the call first, also without its number and outside the window", async () => {
    const near = await createEventAt("2027-04-13T10:00:00.000Z");
    const linked = await createEventAt("2020-04-12T10:00:00.000Z", "CLOSED", "9000000003");

    assert.deepEqual(await readSuggestedIds(await createRecordedCall("PHONE_IN", [linked])), [linked, near]);
  });

  it("puts all events first of a call that has several from before", async () => {
    const near = await createEventAt("2027-04-13T10:00:00.000Z");
    const linkedFar = await createEventAt("2028-04-12T10:00:00.000Z");
    const linkedNear = await createEventAt("2027-06-12T10:00:00.000Z");

    await withOldLinks(async () => {
      const call = await createRecordedCall("PHONE_IN", [linkedFar, linkedNear]);

      assert.deepEqual(await readSuggestedIds(call), [linkedNear, linkedFar, near]);
    });
  });

  it("counts the calls of an event, without its walk-ins", async () => {
    const event = await createEventBooking("PURSUIT");
    const eventBookings = { connect: { id: event } };

    for (const interactionType of ["PHONE_IN", "PHONE_OUT", "MISSED_CALL", "WALK_IN", "WALK_IN"] as const) {
      await prisma.customerInteraction.create({ data: { interactionType, occurredAt, eventBookings } });
    }

    const response = await getSuggestions(await createRecordedCall());

    assertAnswer(response, 200);
    assert.equal(response.body.eventCards[0].callCount, 3);
  });

  it("gives only the event of the call when there is no call record", async () => {
    const event = await createEventBooking("PURSUIT");
    await createEventBooking("PURSUIT");

    assertAnswer(await getSuggestions(await createCall()), 200, { otherNumber: null, eventCards: [], hasMore: false });

    const response = await getSuggestions(await createCall({ eventBookingIds: [event] }));

    assertAnswer(response, 200);
    assert.equal(response.body.otherNumber, null);
    assert.deepEqual(
      response.body.eventCards.map(({ id }: { id: string }) => id),
      [event],
    );
  });

  it("gives the nearest 100 and says that there are more", async () => {
    const call = await createRecordedCall();
    const event = {
      mode: "PHONE_IN",
      eventStatusId: await createStatus("PURSUIT"),
      eventTypeId: await createType(),
      customerName: "Priya Sharma",
      phoneNumber1: caller,
    } as const;
    const startOf = (hours: number) => new Date(occurredAt.getTime() + hours * 60 * 60 * 1000);

    await prisma.eventBooking.createMany({
      data: Array.from({ length: 100 }, (_, index) => ({
        ...event,
        bookingStart: startOf(index + 1),
        bookingEnd: startOf(index + 2),
      })),
    });

    assert.equal((await readSuggestedIds(call)).length, 100);

    await prisma.eventBooking.create({
      data: { ...event, customerName: "Farthest", bookingStart: startOf(-101), bookingEnd: startOf(-100) },
    });
    const response = await getSuggestions(call);

    assertAnswer(response, 200);
    assert.equal(response.body.hasMore, true);
    assert.equal(response.body.eventCards.length, 100);
    assert.ok(
      response.body.eventCards.every(({ customerName }: { customerName: string }) => customerName !== "Farthest"),
    );
  });

  it("refuses an unknown call and a walk-in", async () => {
    const walkIn = await prisma.customerInteraction.create({ data: { interactionType: "WALK_IN", occurredAt } });

    assertAnswer(await getSuggestions("unknown"), 404, { error: "Customer interaction not found." });
    assertAnswer(await getSuggestions(walkIn.id), 400, { error: "Only a call has suggestions." });
  });

  it("is denied to a Viewer, without any event data", async () => {
    const event = await createEventBooking("PURSUIT");
    const call = await createRecordedCall("PHONE_IN", [event]);

    assertAnswer(await getSuggestions(call, await authenticateAs("VIEWER")), 403, {
      error: "You are not authorized to perform this action.",
    });
  });
});
