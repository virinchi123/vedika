import assert from "node:assert/strict";
import { describe, it } from "node:test";

import pg from "pg";

import { FollowupType } from "../src/generated/prisma/enums.js";
import { prisma } from "../src/lib/prisma.js";
import { assertAnswer, createEventBooking, createFollowup } from "./event-test-utils.js";
import {
  api,
  authenticateAs,
  registerAndAuthenticate,
  setupIntegrationTestLifecycle,
} from "./integration-test-utils.js";

const followupTableExists = await (async () => {
  const result = await prisma.$queryRaw<Array<{ exists: boolean }>>`
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.tables
      WHERE table_schema = current_schema()
        AND table_name = 'Followup'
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
  const serviceProvider = await prisma.serviceProvider.create({
    data: {
      name: `Service Provider ${crypto.randomUUID()}`,
      email: `${crypto.randomUUID()}@example.com`,
        commissionRate:13
    },
  });
  const eventBooking = await prisma.eventBooking.create({
    data: {
      mode: "PHONE_IN",
      eventStatusId: eventStatus.id,
      eventTypeId: eventType.id,
      bookingStart: new Date("2026-04-20T10:00:00.000Z"),
      bookingEnd: new Date("2026-04-20T12:00:00.000Z"),
      muhurat: new Date("2026-04-20T09:30:00.000Z"),
      customerName: "Priya Sharma",
      phoneNumber1: "9876543210",
    },
  });
  const customerInteraction = await prisma.customerInteraction.create({
    data: {
      interactionType: "PHONE_IN",
      occurredAt: new Date("2026-04-21T10:00:00.000Z"),
    },
  });

  return {
    eventBooking,
    serviceProvider,
    customerInteraction,
  };
};

const createFollowupRecord = async (
  overrides: Partial<{
    dueDate: Date;
    type: FollowupType;
    description: string | null;
    eventBookingId: string | null;
    serviceProviderId: string | null;
    customerInteractionId: string | null;
  }> = {},
) => {
  const references = await createReferences();

  return prisma.followup.create({
    data: {
      dueDate: new Date("2026-04-22T10:00:00.000Z"),
      type: FollowupType.BOOKING,
      description: "Call customer with update",
      eventBookingId: references.eventBooking.id,
      serviceProviderId: null,
      customerInteractionId: null,
      ...overrides,
    },
  });
};

setupIntegrationTestLifecycle();

describe("followup routes", { skip: !followupTableExists }, () => {
  it("gets a followup by id", async () => {
    const accessToken = await registerAndAuthenticate();
    const followup = await createFollowupRecord();

    const response = await api
      .get(`/followups/${followup.id}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.equal(response.body.followup.id, followup.id);
    assert.equal(response.body.followup.type, FollowupType.BOOKING);
    assert.equal(response.body.followup.customerInteractionId, null);
  });

  it("returns not found when getting an unknown followup", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .get(`/followups/${crypto.randomUUID()}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Followup not found.");
  });

  it("lists followups with cursor pagination", async () => {
    const accessToken = await registerAndAuthenticate();
    const older = await createFollowupRecord({
      dueDate: new Date("2026-04-21T10:00:00.000Z"),
    });
    const newer = await createFollowupRecord({
      dueDate: new Date("2026-04-23T10:00:00.000Z"),
    });

    const firstResponse = await api
      .get("/followups")
      .query({
        limit: 1,
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(firstResponse.status, 200);
    assert.equal(firstResponse.body.followups.length, 1);
    assert.equal(firstResponse.body.followups[0].id, newer.id);
    assert.equal(firstResponse.body.pageInfo.limit, 1);
    assert.equal(firstResponse.body.pageInfo.hasNextPage, true);
    assert.equal(typeof firstResponse.body.pageInfo.nextCursor, "string");

    const secondResponse = await api
      .get("/followups")
      .query({
        limit: 1,
        cursor: firstResponse.body.pageInfo.nextCursor,
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(secondResponse.status, 200);
    assert.equal(secondResponse.body.followups.length, 1);
    assert.equal(secondResponse.body.followups[0].id, older.id);
    assert.equal(secondResponse.body.pageInfo.hasNextPage, false);
    assert.equal(secondResponse.body.pageInfo.nextCursor, null);
  });

  it("filters followups by type", async () => {
    const accessToken = await registerAndAuthenticate();
    const bookingFollowup = await createFollowupRecord();
    const { serviceProvider } = await createReferences();
    await prisma.followup.create({
      data: {
        dueDate: new Date("2026-04-23T10:00:00.000Z"),
        type: FollowupType.SERVICE,
        description: "Confirm provider availability",
        eventBookingId: null,
        serviceProviderId: serviceProvider.id,
        customerInteractionId: null,
      },
    });

    const response = await api
      .get("/followups")
      .query({
        type: FollowupType.BOOKING,
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.equal(response.body.followups.length, 1);
    assert.equal(response.body.followups[0].id, bookingFollowup.id);
  });

  it("filters followups by due date", async () => {
    const accessToken = await registerAndAuthenticate();
    const targetDueDate = "2026-04-23T10:00:00.000Z";
    const targetFollowup = await createFollowupRecord({
      dueDate: new Date(targetDueDate),
    });
    await createFollowupRecord({
      dueDate: new Date("2026-04-24T10:00:00.000Z"),
    });

    const response = await api
      .get("/followups")
      .query({
        dueDate: targetDueDate,
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.equal(response.body.followups.length, 1);
    assert.equal(response.body.followups[0].id, targetFollowup.id);
  });

  it("filters followups by event booking id", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const targetFollowup = await prisma.followup.create({
      data: {
        dueDate: new Date("2026-04-23T10:00:00.000Z"),
        type: FollowupType.BOOKING,
        eventBookingId: references.eventBooking.id,
        serviceProviderId: null,
        customerInteractionId: null,
      },
    });
    await createFollowupRecord();

    const response = await api
      .get("/followups")
      .query({
        eventBookingId: references.eventBooking.id,
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.equal(response.body.followups.length, 1);
    assert.equal(response.body.followups[0].id, targetFollowup.id);
  });

  it("filters followups by service provider id", async () => {
    const accessToken = await registerAndAuthenticate();
    const { serviceProvider } = await createReferences();
    const targetFollowup = await prisma.followup.create({
      data: {
        dueDate: new Date("2026-04-23T10:00:00.000Z"),
        type: FollowupType.SERVICE,
        eventBookingId: null,
        serviceProviderId: serviceProvider.id,
        customerInteractionId: null,
      },
    });
    await createFollowupRecord();

    const response = await api
      .get("/followups")
      .query({
        serviceProviderId: serviceProvider.id,
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.equal(response.body.followups.length, 1);
    assert.equal(response.body.followups[0].id, targetFollowup.id);
  });

  it("creates a booking followup", async () => {
    const accessToken = await registerAndAuthenticate();
    const { eventBooking } = await createReferences();

    const response = await api
      .post("/followups")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        dueDate: "2026-04-24T10:00:00.000Z",
        type: FollowupType.BOOKING,
        description: "  Call customer with update  ",
        eventBookingId: eventBooking.id,
      });

    assert.equal(response.status, 201);
    assert.equal(response.body.followup.type, FollowupType.BOOKING);
    assert.equal(response.body.followup.description, "Call customer with update");
    assert.equal(response.body.followup.eventBookingId, eventBooking.id);
    assert.equal(response.body.followup.serviceProviderId, null);
    assert.equal(response.body.followup.customerInteractionId, null);
  });

  it("creates a service followup", async () => {
    const accessToken = await registerAndAuthenticate();
    const { serviceProvider } = await createReferences();

    const response = await api
      .post("/followups")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        dueDate: "2026-04-24T10:00:00.000Z",
        type: FollowupType.SERVICE,
        serviceProviderId: serviceProvider.id,
      });

    assert.equal(response.status, 201);
    assert.equal(response.body.followup.type, FollowupType.SERVICE);
    assert.equal(response.body.followup.eventBookingId, null);
    assert.equal(response.body.followup.serviceProviderId, serviceProvider.id);
    assert.equal(response.body.followup.customerInteractionId, null);
  });

  it("creates a followup linked to a customer interaction", async () => {
    const accessToken = await registerAndAuthenticate();
    const { eventBooking, customerInteraction } = await createReferences();

    const response = await api
      .post("/followups")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        dueDate: "2026-04-24T10:00:00.000Z",
        type: FollowupType.BOOKING,
        eventBookingId: eventBooking.id,
        customerInteractionId: customerInteraction.id,
      });

    assert.equal(response.status, 201);
    assert.equal(
      response.body.followup.customerInteractionId,
      customerInteraction.id,
    );
  });

  it("needs a type that is known, and ignores spaces around it", async () => {
    const accessToken = await registerAndAuthenticate();
    const { eventBooking } = await createReferences();
    const create = (type: unknown) =>
      api
        .post("/followups")
        .set("Authorization", `Bearer ${accessToken}`)
        .send({ dueDate: "2026-04-12T10:00:00.000Z", type, eventBookingId: eventBooking.id });

    for (const type of ["OTHER", "", 1, null, undefined]) {
      const response = await create(type);

      assert.equal(response.status, 400);
      assert.equal(response.body.error, "type must be one of BOOKING, SERVICE.");
    }

    assert.equal((await create(" BOOKING ")).status, 201);
  });

  it("rejects a booking followup without an event booking id", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/followups")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        dueDate: "2026-04-24T10:00:00.000Z",
        type: FollowupType.BOOKING,
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "eventBookingId is required when type is BOOKING.");
  });

  it("rejects a service followup without a service provider id", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/followups")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        dueDate: "2026-04-24T10:00:00.000Z",
        type: FollowupType.SERVICE,
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "serviceProviderId is required when type is SERVICE.");
  });

  it("rejects a booking followup with a service provider id", async () => {
    const accessToken = await registerAndAuthenticate();
    const { eventBooking, serviceProvider } = await createReferences();

    const response = await api
      .post("/followups")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        dueDate: "2026-04-24T10:00:00.000Z",
        type: FollowupType.BOOKING,
        eventBookingId: eventBooking.id,
        serviceProviderId: serviceProvider.id,
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "serviceProviderId is not allowed when type is BOOKING.");
  });

  it("refuses control characters in the description, except tabs and line breaks", async () => {
    const accessToken = await registerAndAuthenticate();
    const { eventBooking } = await createReferences();
    const create = (description: string) =>
      api.post("/followups").set("Authorization", `Bearer ${accessToken}`).send({
        dueDate: "2026-04-24T10:00:00.000Z",
        type: FollowupType.BOOKING,
        eventBookingId: eventBooking.id,
        description,
      });

    const refused = await create("Call\0back");
    assert.equal(refused.status, 400);
    assert.deepEqual(refused.body, { error: "description must not contain control characters." });

    const created = await create("Call back\n\tafter five");
    assert.equal(created.status, 201);
    assert.equal(created.body.followup.description, "Call back\n\tafter five");
  });

  it("rejects a service followup with an event booking id", async () => {
    const accessToken = await registerAndAuthenticate();
    const { eventBooking, serviceProvider } = await createReferences();

    const response = await api
      .post("/followups")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        dueDate: "2026-04-24T10:00:00.000Z",
        type: FollowupType.SERVICE,
        eventBookingId: eventBooking.id,
        serviceProviderId: serviceProvider.id,
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "eventBookingId is not allowed when type is SERVICE.");
  });

  it("returns not found when creating with an unknown event booking id", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/followups")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        dueDate: "2026-04-24T10:00:00.000Z",
        type: FollowupType.BOOKING,
        eventBookingId: crypto.randomUUID(),
      });

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Event booking not found.");
  });

  it("returns not found when creating with an unknown service provider id", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/followups")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        dueDate: "2026-04-24T10:00:00.000Z",
        type: FollowupType.SERVICE,
        serviceProviderId: crypto.randomUUID(),
      });

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Service provider not found.");
  });

  it("returns not found when creating with an unknown customer interaction id", async () => {
    const accessToken = await registerAndAuthenticate();
    const { eventBooking } = await createReferences();

    const response = await api
      .post("/followups")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        dueDate: "2026-04-24T10:00:00.000Z",
        type: FollowupType.BOOKING,
        eventBookingId: eventBooking.id,
        customerInteractionId: crypto.randomUUID(),
      });

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Customer interaction not found.");
  });

  it("deletes a followup by id", async () => {
    const accessToken = await registerAndAuthenticate();
    const followup = await createFollowupRecord();

    const response = await api
      .delete(`/followups/${followup.id}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 204);

    const deletedFollowup = await prisma.followup.findUnique({
      where: {
        id: followup.id,
      },
    });

    assert.equal(deletedFollowup, null);
  });

  it("returns not found when deleting an unknown followup", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .delete(`/followups/${crypto.randomUUID()}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Followup not found.");
  });
});

describe("the event of a listed follow-up", { skip: !followupTableExists }, () => {
  type ListedFollowup = { id: string; eventBooking: object | null; lastCompletedAt: string | null };

  const list = async (accessToken: string, query: object = {}): Promise<ListedFollowup[]> => {
    const response = await api.get("/followups").query(query).set("Authorization", `Bearer ${accessToken}`);
    assertAnswer(response, 200);

    return response.body.followups;
  };
  const markDone = async (accessToken: string, id: string): Promise<string> => {
    assertAnswer(await api.post(`/followups/${id}/done`).set("Authorization", `Bearer ${accessToken}`), 200);
    const { completedAt } = await prisma.followup.findUniqueOrThrow({ where: { id } });

    return completedAt!.toISOString();
  };
  const createServiceFollowup = async (details: { eventBookingId?: string; completedAt?: Date } = {}) => {
    const { id: serviceProviderId } = await prisma.serviceProvider.create({
      data: { name: `Vendor ${crypto.randomUUID()}`, commissionRate: 10 },
    });

    return prisma.followup.create({
      data: { type: "SERVICE", dueDate: new Date("2030-01-05"), serviceProviderId, ...details },
    });
  };

  it("comes with the follow-up, and only in the list", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventBookingId = await createEventBooking("PURSUIT", { phoneNumber2: "9876543211" });
    const { eventStatusId } = await prisma.eventBooking.findUniqueOrThrow({ where: { id: eventBookingId } });
    const id = await createFollowup(eventBookingId, "2030-01-05");

    const [followup] = await list(accessToken);
    const { eventBooking, lastCompletedAt, ...rest } = followup!;

    assert.deepEqual(eventBooking, {
      id: eventBookingId,
      customerName: "Priya Sharma",
      bookingStart: "2027-04-20T10:00:00.000Z",
      phoneNumber1: "9876543210",
      eventStatusId,
    });
    assert.equal(lastCompletedAt, null);
    assertAnswer(await api.get(`/followups/${id}`).set("Authorization", `Bearer ${accessToken}`), 200, {
      followup: rest,
    });

    const created = await api
      .post("/followups")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ dueDate: "2030-01-08T00:00:00.000Z", type: "BOOKING", eventBookingId });
    assertAnswer(created, 201);
    assert.deepEqual(Object.keys(created.body.followup).sort(), Object.keys(rest).sort());
  });

  it("tells when it was last followed up, also after the next date is moved", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventBookingId = await createEventBooking("PURSUIT");
    const neverFollowedUp = await createFollowup(await createEventBooking("PURSUIT"), "2030-01-05");
    const readLast = async () =>
      Object.fromEntries((await list(accessToken)).map(({ id, lastCompletedAt }) => [id, lastCompletedAt]));
    const readOpenId = async () =>
      (await prisma.followup.findFirstOrThrow({ where: { eventBookingId, completedAt: null } })).id;
    const firstId = await createFollowup(eventBookingId, "2030-01-05");

    assert.deepEqual(await readLast(), { [firstId]: null, [neverFollowedUp]: null });

    const firstDone = await markDone(accessToken, firstId);
    const secondId = await readOpenId();
    assert.deepEqual(await readLast(), { [secondId]: firstDone, [neverFollowedUp]: null });

    const { updatedAt } = await prisma.eventBooking.findUniqueOrThrow({ where: { id: eventBookingId } });
    assertAnswer(
      await api
        .patch(`/event-bookings/${eventBookingId}`)
        .set("Authorization", `Bearer ${accessToken}`)
        .send({ baseUpdatedAt: updatedAt, nextFollowupDate: "2030-02-01" }),
      200,
    );
    const moved = await prisma.followup.findUniqueOrThrow({ where: { id: secondId } });
    assert.equal(moved.dueDate.toISOString(), "2030-02-01T00:00:00.000Z");
    assert.deepEqual(await readLast(), { [secondId]: firstDone, [neverFollowedUp]: null });

    const secondDone = await markDone(accessToken, secondId);
    assert.ok(secondDone > firstDone);
    assert.deepEqual(await readLast(), { [await readOpenId()]: secondDone, [neverFollowedUp]: null });
  });

  it("isn't last followed up by a done follow-up of a service provider", async () => {
    const accessToken = await authenticateAs("VIEWER");
    const eventBookingId = await createEventBooking("PURSUIT");
    const id = await createFollowup(eventBookingId, "2030-01-05", { number: 2 });
    await createServiceFollowup({ eventBookingId, completedAt: new Date("2029-12-02T10:00:00.000Z") });

    assert.deepEqual((await list(accessToken)).map((each) => [each.id, each.lastCompletedAt]), [[id, null]]);

    await createFollowup(eventBookingId, "2029-12-01", {
      number: 1,
      completedAt: new Date("2029-12-01T10:00:00.000Z"),
    });

    assert.deepEqual(
      (await list(accessToken)).map((each) => [each.id, each.lastCompletedAt]),
      [[id, "2029-12-01T10:00:00.000Z"]],
    );
  });

  it("is null without an event, and so is the time", async () => {
    const accessToken = await authenticateAs("VIEWER");
    const { id } = await createServiceFollowup();

    assert.deepEqual(
      (await list(accessToken)).map((each) => [each.id, each.eventBooking, each.lastCompletedAt]),
      [[id, null, null]],
    );
  });

  it("takes as many reads for many events as for one, and none for the times of a page without events", async (context) => {
    const accessToken = await authenticateAs("VIEWER");
    const { query } = pg.Pool.prototype;
    const spy = context.mock.method(pg.Pool.prototype, "query", function (this: pg.Pool, ...args: unknown[]) {
      return Reflect.apply(query, this, args) as unknown;
    });
    const countReads = async (type: FollowupType, expectedFollowups: number) => {
      spy.mock.resetCalls();
      assert.equal((await list(accessToken, { type })).length, expectedFollowups);
      const statements = spy.mock.calls.map(({ arguments: [statement] }) => JSON.stringify(statement));

      return {
        all: statements.length,
        followups: statements.filter((statement) => statement.includes('\\"Followup\\"')).length,
      };
    };
    const addEvent = async () => {
      const eventBookingId = await createEventBooking("PURSUIT");
      await createFollowup(eventBookingId, "2030-01-05", { number: 1, completedAt: new Date() });
      await createFollowup(eventBookingId, "2030-01-08", { number: 2 });
    };
    await createServiceFollowup();
    await addEvent();
    const forOne = await countReads("BOOKING", 1);

    await addEvent();
    await addEvent();

    assert.equal(forOne.followups, 2);
    assert.deepEqual(await countReads("BOOKING", 3), forOne);
    assert.equal((await countReads("SERVICE", 1)).followups, 1);
  });
});
