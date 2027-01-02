import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { EventStatusType } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import {
  api,
  authenticateAs,
  registerAndAuthenticate,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";

const createEventStatusRecord = async (name: string, createdAt: string) => {
  return prisma.eventStatus.create({
    data: {
      name,
      createdAt: new Date(createdAt),
    },
  });
};

const nextTypes: Record<EventStatusType, EventStatusType[]> = {
  PURSUIT: ["CONFIRMED", "CLOSED_LOST"],
  CONFIRMED: ["CANCELLED", "CLOSED"],
  CLOSED: [],
  CANCELLED: ["CONFIRMED"],
  CLOSED_LOST: ["PURSUIT"],
};

const needsNextFollowup: Record<EventStatusType, boolean> = {
  PURSUIT: true,
  CONFIRMED: true,
  CLOSED: false,
  CANCELLED: false,
  CLOSED_LOST: false,
};

// What the server adds to a stored status.
const withRules = <TStatus extends { type: EventStatusType }>(status: TStatus) => ({
  ...status,
  nextTypes: nextTypes[status.type],
  needsNextFollowup: needsNextFollowup[status.type],
});

setupIntegrationTestLifecycle();

describe("GET /event-statuses", () => {
  it("lists event statuses with cursor pagination", async () => {
    const accessToken = await registerAndAuthenticate();
    await createEventStatusRecord("Oldest Status", "2026-04-10T10:00:00.000Z");
    await createEventStatusRecord("Middle Status", "2026-04-11T10:00:00.000Z");
    const newestEventStatus = await createEventStatusRecord("Newest Status", "2026-04-12T10:00:00.000Z");

    const response = await api
      .get("/event-statuses")
      .query({
        limit: "2",
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.eventStatuses.map((eventStatus: { name: string }) => eventStatus.name),
      ["Newest Status", "Middle Status"],
    );
    assert.equal(response.body.pageInfo.limit, 2);
    assert.equal(response.body.pageInfo.hasNextPage, true);
    assert.ok(typeof response.body.pageInfo.nextCursor === "string");
    assert.equal(response.body.eventStatuses[0].id, newestEventStatus.id);
  });

  it("lists each status with its type, whether it is enabled, and the rules of its type", async () => {
    const accessToken = await registerAndAuthenticate();
    const booked = await prisma.eventStatus.create({ data: { name: "Booked", type: "CONFIRMED", enabled: false } });

    const response = await api.get("/event-statuses").set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.deepEqual(response.body.eventStatuses, [
      {
        id: booked.id,
        name: "Booked",
        type: "CONFIRMED",
        enabled: false,
        createdAt: booked.createdAt.toISOString(),
        updatedAt: booked.updatedAt.toISOString(),
        nextTypes: ["CANCELLED", "CLOSED"],
        needsNextFollowup: true,
      },
    ]);
  });

  it("lists the next page when a cursor is provided", async () => {
    const accessToken = await registerAndAuthenticate();
    await createEventStatusRecord("Oldest Status", "2026-04-10T10:00:00.000Z");
    await createEventStatusRecord("Middle Status", "2026-04-11T10:00:00.000Z");
    await createEventStatusRecord("Newest Status", "2026-04-12T10:00:00.000Z");

    const firstPageResponse = await api
      .get("/event-statuses")
      .query({
        limit: "1",
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(firstPageResponse.status, 200);
    assert.ok(typeof firstPageResponse.body.pageInfo.nextCursor === "string");

    const response = await api
      .get("/event-statuses")
      .query({
        limit: "1",
        cursor: firstPageResponse.body.pageInfo.nextCursor,
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.eventStatuses.map((eventStatus: { name: string }) => eventStatus.name),
      ["Middle Status"],
    );
    assert.equal(response.body.pageInfo.limit, 1);
    assert.equal(response.body.pageInfo.hasNextPage, true);
    assert.ok(typeof response.body.pageInfo.nextCursor === "string");
  });

  it("rejects unauthenticated list requests", async () => {
    const response = await api.get("/event-statuses");

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid or missing access token.");
  });

  it("rejects invalid pagination params", async () => {
    const accessToken = await registerAndAuthenticate();

    const invalidLimitResponse = await api
      .get("/event-statuses")
      .query({
        limit: "0",
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(invalidLimitResponse.status, 400);
    assert.equal(invalidLimitResponse.body.error, "limit must be a positive integer.");

    const invalidCursorResponse = await api
      .get("/event-statuses")
      .query({
        cursor: "not-a-valid-cursor",
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(invalidCursorResponse.status, 400);
    assert.equal(invalidCursorResponse.body.error, "cursor must be a valid cursor.");
  });
});

// Each status gets its name in lower case as its id, and is a day newer than the one before it.
const createStatuses = async (...statuses: Array<[type: EventStatusType, name: string, enabled?: boolean]>) => {
  for (const [index, [type, name, enabled = true]] of statuses.entries()) {
    await prisma.eventStatus.create({
      data: { id: name.toLowerCase(), type, name, enabled, createdAt: new Date(Date.UTC(2026, 3, 10 + index)) },
    });
  }
};

const readStatuses = () => prisma.eventStatus.findMany({ orderBy: { id: "asc" } });

const save = async (accessToken: string, body?: unknown) =>
  api
    .patch("/event-statuses")
    .set("Authorization", `Bearer ${accessToken}`)
    .send(body as object);

const summarize = (statuses: Array<{ type: string; name: string; enabled: boolean }>) =>
  statuses.map(({ type, name, enabled }) => `${type} ${name}${enabled ? "" : " (disabled)"}`);

const assertSaved = (response: Awaited<ReturnType<typeof save>>, expected: string[]) => {
  assert.equal(response.status, 200, response.text);
  assert.deepEqual(Object.keys(response.body), ["eventStatuses"]);
  assert.deepEqual(summarize(response.body.eventStatuses), expected);
};

const assertRefused = (response: Awaited<ReturnType<typeof save>>, status: number, error: string) => {
  assert.equal(response.status, status, `${error} ${response.text}`);
  assert.deepEqual(response.body, { error });
};

describe("access to event status changes", () => {
  const body = { add: [{ type: "CONFIRMED", name: "Booked" }], update: [{ id: "enquiry", name: "Lead" }] };

  for (const role of ["ADMIN", "MANAGER"] as const) {
    it(`is given to the role ${role}`, async () => {
      const accessToken = await authenticateAs(role);
      await createStatuses(["PURSUIT", "Enquiry"]);

      assertSaved(await save(accessToken, body), ["PURSUIT Lead", "CONFIRMED Booked"]);
    });
  }

  it("is denied to a Viewer, and to a caller without a token", async () => {
    const accessToken = await authenticateAs("VIEWER");
    await createStatuses(["PURSUIT", "Enquiry"]);
    const before = await readStatuses();

    assertRefused(await save(accessToken, body), 403, "You are not authorized to perform this action.");
    assertRefused(await api.patch("/event-statuses").send(body), 401, "Invalid or missing access token.");
    assert.deepEqual(await readStatuses(), before);
  });

  it("has no routes that create, replace or delete a single status", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createStatuses(["PURSUIT", "Enquiry"], ["CONFIRMED", "Booked"]);
    const before = await readStatuses();

    for (const [method, url] of [
      ["post", "/event-statuses"],
      ["put", "/event-statuses/booked"],
      ["delete", "/event-statuses/booked"],
    ] as const) {
      const response = await api[method](url).set("Authorization", `Bearer ${accessToken}`).send({ name: "Changed" });

      assert.equal(response.status, 404, `${method} ${url}`);
    }

    assert.deepEqual(await readStatuses(), before);
  });
});

describe("PATCH /event-statuses", () => {
  it("saves adds, a rename and a disable together, and lists every status by type, oldest first", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createStatuses(
      ["CLOSED_LOST", "Closed-Lost"],
      ["CANCELLED", "Cancelled"],
      ["CONFIRMED", "Booked"],
      ["CONFIRMED", "Confirmed"],
      ["CLOSED", "Completed"],
      ["PURSUIT", "Enquiry"],
    );
    const before = await readStatuses();

    const response = await save(accessToken, {
      add: [
        { type: "CONFIRMED", name: "  Venue held  " },
        { type: "PURSUIT", name: "Follow-up", enabled: false },
        { type: "CONFIRMED", name: "Advance paid", enabled: true },
      ],
      update: [
        { id: "booked", name: " Date booked " },
        { id: "cancelled", enabled: false },
      ],
    });

    assertSaved(response, [
      "PURSUIT Enquiry",
      "PURSUIT Follow-up (disabled)",
      "CONFIRMED Date booked",
      "CONFIRMED Confirmed",
      "CONFIRMED Venue held",
      "CONFIRMED Advance paid",
      "CLOSED Completed",
      "CANCELLED Cancelled (disabled)",
      "CLOSED_LOST Closed-Lost",
    ]);

    const stored = await readStatuses();
    const listed = [...response.body.eventStatuses].sort((a, b) => (a.id < b.id ? -1 : 1));

    assert.deepEqual(JSON.parse(JSON.stringify(stored.map(withRules))), listed);

    for (const { id, type, createdAt } of before) {
      const kept = stored.find((status) => status.id === id);

      assert.deepEqual([kept?.type, kept?.createdAt], [type, createdAt], id);
    }
  });

  it("keeps the order in which statuses are added, in one request and in several", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const names = Array.from({ length: 50 }, (_, index) => `Status ${(index * 7) % 50}`);
    const toAdds = (added: string[]) => added.map((name) => ({ type: "PURSUIT", name }));

    await save(accessToken, { add: toAdds(names.slice(0, 48)), update: [] });
    await save(accessToken, { add: toAdds(names.slice(48, 49)), update: [] });
    const response = await save(accessToken, { add: toAdds(names.slice(49)), update: [] });

    assertSaved(
      response,
      names.map((name) => `PURSUIT ${name}`),
    );
  });

  it("accepts a request with only one of the lists, and 100 changes", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createStatuses(["PURSUIT", "Enquiry"]);

    assertSaved(await save(accessToken, { update: [{ id: "enquiry", name: "Lead" }] }), ["PURSUIT Lead"]);

    const add = Array.from({ length: 99 }, (_, index) => ({ type: "CLOSED", name: `Status ${index}` }));
    assertSaved(await save(accessToken, { add }), [
      "PURSUIT Lead",
      ...add.map(({ name }) => `CLOSED ${name}`),
    ]);

    const response = await save(accessToken, {
      add: add.map(({ name }) => ({ type: "CANCELLED", name })),
      update: [{ id: "enquiry", enabled: true }],
    });

    assert.equal(response.status, 200);
    assert.equal(await prisma.eventStatus.count(), 199);
  });

  it("keeps the field that an update leaves out", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createStatuses(["PURSUIT", "Enquiry"], ["CONFIRMED", "Booked"]);

    for (const [change, expected] of [
      [{ enabled: false }, "CONFIRMED Booked (disabled)"],
      [{ name: "Confirmed" }, "CONFIRMED Confirmed (disabled)"],
      [{ enabled: true }, "CONFIRMED Confirmed"],
      [{ name: "Booked", enabled: false }, "CONFIRMED Booked (disabled)"],
    ] as const) {
      assertSaved(await save(accessToken, { add: [], update: [{ id: "booked", ...change }] }), [
        "PURSUIT Enquiry",
        expected,
      ]);
    }
  });

  it("refuses an invalid request, and saves none of its changes", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createStatuses(["PURSUIT", "Enquiry"], ["CONFIRMED", "Booked"], ["CONFIRMED", "Confirmed", false]);
    const before = await readStatuses();
    const validAdd = { type: "CONFIRMED", name: "Venue held" };
    const validUpdate = { id: "booked", name: "Date booked" };
    const badNames: Array<[name: unknown, error: string]> = [
      [null, "Event status name must be a string."],
      [7, "Event status name must be a string."],
      ["", "Event status name is required."],
      [" \u200b ", "Event status name is required."],
      ["x".repeat(81), "Event status name must be 80 characters or fewer."],
      ["Boo\0ked", "Event status name must not contain control characters."],
    ];
    const typeError = "type must be one of PURSUIT, CONFIRMED, CLOSED, CANCELLED, CLOSED_LOST.";
    const noChange = "At least one change must be provided.";

    for (const [body, status, error] of [
      [undefined, 400, "body must be an object."],
      [[], 400, "body must be an object."],
      [{}, 400, noChange],
      [{ add: [], update: [] }, 400, noChange],
      [{ add: {}, update: [validUpdate] }, 400, "add must be an array."],
      [{ add: [validAdd], update: null }, 400, "update must be an array."],
      [
        { add: Array.from({ length: 100 }, (_, index) => ({ ...validAdd, name: `Status ${index}` })), update: [validUpdate] },
        400,
        "At most 100 changes can be saved at once.",
      ],
      [{ add: [validAdd, "Booked"], update: [] }, 400, "add[1] must be an object."],
      [{ add: [validAdd], update: [null] }, 400, "update[0] must be an object."],
      [{ add: [validAdd, { type: "LOST", name: "Lost" }], update: [] }, 400, typeError],
      [{ add: [validAdd, { type: "toString", name: "Lost" }], update: [] }, 400, typeError],
      [{ add: [validAdd, { name: "Lost" }], update: [] }, 400, typeError],
      [{ add: [validAdd, { type: "CLOSED" }], update: [] }, 400, "Event status name must be a string."],
      [{ add: [validAdd, { type: "CLOSED", name: "Done", enabled: null }], update: [] }, 400, "enabled must be a boolean."],
      [{ add: [validAdd], update: [{ id: "enquiry", enabled: "no" }] }, 400, "enabled must be a boolean."],
      [{ add: [validAdd], update: [{ id: "booked" }] }, 400, "At least one of name or enabled must be provided."],
      [
        { add: [validAdd], update: [{ ...validUpdate, type: "CONFIRMED" }] },
        400,
        "An event status can't change its type.",
      ],
      [{ add: [validAdd], update: [{ id: "booked", type: "CLOSED" }] }, 400, "An event status can't change its type."],
      [
        { add: [validAdd], update: [validUpdate, { id: " booked ", enabled: false }] },
        400,
        "Each event status can be changed only once.",
      ],
      [{ add: [validAdd], update: [{ name: "Lead" }] }, 400, "eventStatusId must be a string."],
      [{ add: [validAdd], update: [validUpdate, { id: "unknown", enabled: true }] }, 404, "Event status not found."],
      [
        { add: [validAdd, { type: "CONFIRMED", name: "Booked" }], update: [{ id: "enquiry", name: "Lead" }] },
        409,
        '"Booked" already exists under Confirmed.',
      ],
      [
        { add: [validAdd], update: [{ id: "booked", name: "Confirmed" }] },
        409,
        '"Confirmed" already exists under Confirmed.',
      ],
      [
        { add: [validAdd], update: [validUpdate, { id: "enquiry", enabled: false }] },
        409,
        "Keep at least one Pursuit status enabled, so new events can be created.",
      ],
      ...badNames.flatMap(([name, error]) => [
        [{ add: [validAdd, { type: "CLOSED", name }], update: [] }, 400, error] as const,
        [{ add: [validAdd], update: [{ id: "booked", name }] }, 400, error] as const,
      ]),
    ] as Array<[body: unknown, status: number, error: string]>) {
      assertRefused(await save(accessToken, body), status, error);
    }

    assert.deepEqual(await readStatuses(), before);
  });
});

describe("event status names", () => {
  it("are unique within a type, ignoring capitals and counting disabled statuses", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createStatuses(
      ["PURSUIT", "Enquiry"],
      ["CONFIRMED", "Booked"],
      ["CONFIRMED", "Held", false],
      ["CLOSED", "Completed"],
      ["CLOSED_LOST", "Closed-Lost"],
    );
    const before = await readStatuses();

    for (const [body, error] of [
      [{ add: [{ type: "CONFIRMED", name: "booked" }] }, '"Booked" already exists under Confirmed.'],
      [{ add: [{ type: "CONFIRMED", name: " HELD " }] }, '"Held" already exists under Confirmed.'],
      [{ add: [{ type: "CLOSED_LOST", name: "closed-\u200blost" }] }, '"Closed-Lost" already exists under Closed-Lost.'],
      [{ update: [{ id: "held", name: "booked" }] }, '"Booked" already exists under Confirmed.'],
      [{ update: [{ id: "booked", name: "held" }] }, '"Held" already exists under Confirmed.'],
      [
        {
          add: [
            { type: "CLOSED", name: "Done" },
            { type: "CLOSED", name: "done" },
          ],
        },
        '"Done" already exists under Closed.',
      ],
      [
        { add: [{ type: "CLOSED", name: "DONE" }], update: [{ id: "completed", name: "Done" }] },
        '"Done" already exists under Closed.',
      ],
    ] as const) {
      assertRefused(await save(accessToken, body), 409, error);
    }

    assert.deepEqual(await readStatuses(), before);

    assertSaved(await save(accessToken, { add: [{ type: "CLOSED", name: "booked" }] }), [
      "PURSUIT Enquiry",
      "CONFIRMED Booked",
      "CONFIRMED Held (disabled)",
      "CLOSED Completed",
      "CLOSED booked",
      "CLOSED_LOST Closed-Lost",
    ]);
  });

  it("can change only their capitals", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createStatuses(["PURSUIT", "Enquiry"]);

    assertSaved(await save(accessToken, { update: [{ id: "enquiry", name: "ENQUIRY" }] }), ["PURSUIT ENQUIRY"]);
  });

  it("can be swapped, and taken over from a status that is renamed in the same request", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createStatuses(["PURSUIT", "Enquiry"], ["CONFIRMED", "Booked"], ["CONFIRMED", "Confirmed"]);

    const swapped = await save(accessToken, {
      update: [
        { id: "booked", name: "Confirmed" },
        { id: "confirmed", name: "Booked" },
      ],
    });

    assertSaved(swapped, ["PURSUIT Enquiry", "CONFIRMED Confirmed", "CONFIRMED Booked"]);
    assert.deepEqual(
      swapped.body.eventStatuses.map(({ id }: { id: string }) => id),
      ["enquiry", "booked", "confirmed"],
    );

    const takenOver = await save(accessToken, {
      add: [{ type: "CONFIRMED", name: "Booked" }],
      update: [{ id: "confirmed", name: "Venue held" }],
    });

    assertSaved(takenOver, [
      "PURSUIT Enquiry",
      "CONFIRMED Confirmed",
      "CONFIRMED Venue held",
      "CONFIRMED Booked",
    ]);
  });
});

describe("the last enabled status of a type", () => {
  it("can be disabled for Pursuit only when the same request leaves another one enabled", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const error = "Keep at least one Pursuit status enabled, so new events can be created.";
    const disable = { id: "enquiry", enabled: false };
    await createStatuses(["PURSUIT", "Enquiry"], ["PURSUIT", "Lead", false], ["CONFIRMED", "Booked"]);

    assertRefused(await save(accessToken, { update: [disable] }), 409, error);
    assertRefused(
      await save(accessToken, { add: [{ type: "PURSUIT", name: "Follow-up", enabled: false }], update: [disable] }),
      409,
      error,
    );
    assertSaved(await save(accessToken, { add: [{ type: "PURSUIT", name: "Follow-up" }], update: [disable] }), [
      "PURSUIT Enquiry (disabled)",
      "PURSUIT Lead (disabled)",
      "PURSUIT Follow-up",
      "CONFIRMED Booked",
    ]);
  });

  it("can be disabled for another type", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createStatuses(["PURSUIT", "Enquiry"], ["CANCELLED", "Cancelled"]);

    assertSaved(await save(accessToken, { update: [{ id: "cancelled", enabled: false }] }), [
      "PURSUIT Enquiry",
      "CANCELLED Cancelled (disabled)",
    ]);
  });
});

describe("event status changes at the same time", () => {
  const lockStatuses = 'SELECT "id" FROM "EventStatus"';

  // Holds every status until both requests are waiting, so that neither finishes before the other starts.
  const saveTogether = async (accessToken: string, bodies: [object, object]) => {
    let responses: Promise<Array<Awaited<ReturnType<typeof save>>>> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.$queryRaw`SELECT 1 FROM "EventStatus" FOR SHARE`;
      responses = Promise.all(bodies.map((body) => save(accessToken, body)));
      await waitForBlockedStatement(lockStatuses);
      await waitForBlockedStatement("SELECT pg_advisory_xact_lock");
    });

    return (await responses!).sort((a, b) => a.status - b.status);
  };

  it("add one status when both add the same name, and none when a saved add is repeated", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const body = { add: [{ type: "CONFIRMED", name: "Booked" }], update: [] };
    await createStatuses(["PURSUIT", "Enquiry"]);

    const [saved, refused] = await saveTogether(accessToken, [body, body]);

    assertSaved(saved!, ["PURSUIT Enquiry", "CONFIRMED Booked"]);
    assertRefused(refused!, 409, '"Booked" already exists under Confirmed.');
    assertRefused(await save(accessToken, body), 409, '"Booked" already exists under Confirmed.');
    assert.equal(await prisma.eventStatus.count({ where: { name: "Booked" } }), 1);
  });

  it("don't disable both of the last two enabled Pursuit statuses", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createStatuses(["PURSUIT", "Enquiry"], ["PURSUIT", "Lead"]);

    const [saved, refused] = await saveTogether(accessToken, [
      { update: [{ id: "enquiry", enabled: false }] },
      { update: [{ id: "lead", enabled: false }] },
    ]);

    assert.equal(saved!.status, 200, saved!.text);
    assertRefused(refused!, 409, "Keep at least one Pursuit status enabled, so new events can be created.");
    assert.equal(await prisma.eventStatus.count({ where: { enabled: true } }), 1);
  });

  // The previous backend version adds statuses without taking any lock.
  it("refuse a name that something else takes while they run", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createStatuses(["PURSUIT", "Enquiry"], ["PURSUIT", "Lead"]);
    const before = await readStatuses();

    for (const [body, blockedStatement] of [
      [{ add: [{ type: "PURSUIT", name: "Follow-up" }] }, 'INSERT INTO "public"."EventStatus"'],
      [{ update: [{ id: "lead", name: "Follow-up" }] }, 'UPDATE "public"."EventStatus"'],
    ] as const) {
      let pendingSave: ReturnType<typeof save> | undefined;

      await prisma.$transaction(async (transactionClient) => {
        await transactionClient.eventStatus.create({ data: { id: "other", name: "Follow-up" } });
        pendingSave = save(accessToken, body);
        await waitForBlockedStatement(blockedStatement);
      });

      assertRefused(await pendingSave!, 409, '"Follow-up" already exists under Pursuit.');
      await prisma.eventStatus.delete({ where: { id: "other" } });
      assert.deepEqual(await readStatuses(), before);
    }
  });

  // Newest first, so reading them without an order wouldn't happen to give the order of their ids.
  const createTwoStatusesAndEvent = async () => {
    await createStatuses(["PURSUIT", "Enquiry"], ["CLOSED", "B"], ["CONFIRMED", "A"]);
    const eventType = await prisma.eventType.create({ data: { name: "Wedding" } });
    const event = {
      mode: "PHONE_IN",
      eventStatusId: "a",
      eventTypeId: eventType.id,
      bookingStart: "2026-04-20T10:00:00.000Z",
      bookingEnd: "2026-04-20T12:00:00.000Z",
      customerName: "Priya Sharma",
      phoneNumber1: "9876543210",
    } as const;
    const { id } = await prisma.eventBooking.create({ data: event });

    return { id, event };
  };
  // B comes first here, so that the order of the request isn't the order of the ids either.
  const renameBAndDisableA = { update: [{ id: "b", name: "Renamed" }, { id: "a", enabled: false }] };
  const statusesAfterSave = ["PURSUIT Enquiry", "CONFIRMED A (disabled)", "CLOSED Renamed"];

  // Holds B until both requests wait. If they locked A and B in different orders, the first in the queue for B would
  // then need A from the other one, which needs B: a deadlock.
  for (const first of ["save", "event"] as const) {
    it(`don't fail an event that moves between the statuses they change, when the ${first} comes first`, async () => {
      const accessToken = await authenticateAs("ADMIN");
      const { id, event } = await createTwoStatusesAndEvent();
      const requests = {
        save: { send: () => save(accessToken, renameBAndDisableA), blockedStatement: lockStatuses },
        event: {
          send: async () =>
            api
              .put(`/event-bookings/${id}`)
              .set("Authorization", `Bearer ${accessToken}`)
              .send({ ...event, eventStatusId: "b", serviceProviderIds: [] }),
          blockedStatement: 'SELECT "id", "type", "enabled" FROM "EventStatus"',
        },
      };
      const responses: Partial<Record<keyof typeof requests, ReturnType<typeof save>>> = {};

      await prisma.$transaction(async (transactionClient) => {
        await transactionClient.$queryRaw`SELECT 1 FROM "EventStatus" WHERE "id" = 'b' FOR NO KEY UPDATE`;

        for (const name of [first, first === "save" ? "event" : "save"] as const) {
          responses[name] = requests[name].send();
          await waitForBlockedStatement(requests[name].blockedStatement);
        }
      });

      const [saved, moved] = await Promise.all([responses.save!, responses.event!]);

      assertSaved(saved, statusesAfterSave);
      assert.equal(moved.status, 200, moved.text);
      assert.equal((await prisma.eventBooking.findUniqueOrThrow({ where: { id } })).eventStatusId, "b");
    });
  }

  it("wait for a transaction that locks the same statuses in the order of their ids", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id } = await createTwoStatusesAndEvent();
    let pendingSave: ReturnType<typeof save> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.$queryRaw`SELECT 1 FROM "EventStatus" WHERE "id" = 'a' FOR SHARE`;
      pendingSave = save(accessToken, renameBAndDisableA);
      await waitForBlockedStatement(lockStatuses);
      await transactionClient.$queryRaw`SELECT 1 FROM "EventStatus" WHERE "id" = 'b' FOR SHARE`;
      await transactionClient.eventBooking.update({ where: { id }, data: { eventStatusId: "b" } });
    });

    assertSaved(await pendingSave!, statusesAfterSave);
  });
});
