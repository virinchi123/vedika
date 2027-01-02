import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { prisma } from "../src/lib/prisma.js";
import {
  api,
  authenticateAs,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";

const presetNames = [
  "Marriage",
  "Reception",
  "Teenage Functions",
  "Wedding festivities",
  "Corporate Event",
  "Other Functions",
  "Birthday",
];
const newBaseType = { name: "Housewarming", defaultStartTime: "06:30:00", defaultDurationInMinutes: 90 };
const nameTaken = "An Event Base Type with this name already exists. Please enter a different name.";
const badTime = "defaultStartTime must be a valid time of day in HH:mm or HH:mm:ss format.";
const badLength = "defaultDurationInMinutes must be a whole number from 1 to 59940.";

const send = async (method: "get" | "post" | "patch", accessToken: string, body?: unknown) =>
  api[method]("/event-base-types")
    .set("Authorization", `Bearer ${accessToken}`)
    .send(body as object);

const add = (accessToken: string, body?: unknown) => send("post", accessToken, body);
const save = (accessToken: string, body?: unknown) => send("patch", accessToken, body);

type Response = Awaited<ReturnType<typeof send>>;
type Listed = { name: string; enabled: boolean; defaultStartTime: string; defaultDurationInMinutes: number };

const readBaseTypes = () => prisma.eventBaseType.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
const findId = async (name: string) => (await prisma.eventBaseType.findFirstOrThrow({ where: { name } })).id;

const assertRefused = (response: Response, status: number, error: string) => {
  assert.equal(response.status, status, `${error} ${response.text}`);
  assert.deepEqual(response.body, { error });
};

// Checks the whole list, and returns each base type as one line.
const readList = (response: Response): string[] => {
  assert.equal(response.status, 200, response.text);
  assert.deepEqual(Object.keys(response.body), ["eventBaseTypes"]);

  return response.body.eventBaseTypes.map(
    ({ name, enabled, defaultStartTime, defaultDurationInMinutes }: Listed) =>
      `${name} ${defaultStartTime} ${defaultDurationInMinutes}${enabled ? "" : " (disabled)"}`,
  );
};

const presetLines = (changed: Record<string, string> = {}) =>
  presetNames.map((name) => `${name} ${changed[name] ?? "08:00:00 240"}`);

setupIntegrationTestLifecycle();

describe("access to event base types", () => {
  for (const role of ["ADMIN", "MANAGER"] as const) {
    it(`lets the role ${role} read, add and change them`, async () => {
      const accessToken = await authenticateAs(role);
      const update = [{ id: await findId("Marriage"), enabled: false }];

      assert.equal((await send("get", accessToken)).status, 200);
      assert.equal((await add(accessToken, newBaseType)).status, 201);
      assert.equal((await save(accessToken, { update })).status, 200);
    });
  }

  it("lets a Viewer read them and change nothing", async () => {
    const accessToken = await authenticateAs("VIEWER");
    const update = [{ id: await findId("Marriage"), enabled: false }];
    const before = await readBaseTypes();
    const denied = "You are not authorized to perform this action.";

    assert.deepEqual(readList(await send("get", accessToken)), presetLines());
    assertRefused(await add(accessToken, newBaseType), 403, denied);
    assertRefused(await save(accessToken, { update }), 403, denied);
    assert.deepEqual(await readBaseTypes(), before);
  });

  it("has no routes that delete, replace or read a single base type", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const id = await findId("Marriage");
    const before = await readBaseTypes();

    for (const [method, url] of [
      ["delete", `/event-base-types/${id}`],
      ["delete", "/event-base-types"],
      ["put", `/event-base-types/${id}`],
      ["get", `/event-base-types/${id}`],
    ] as const) {
      const response = await api[method](url).set("Authorization", `Bearer ${accessToken}`);

      assert.equal(response.status, 404, `${method} ${url}`);
    }

    assert.deepEqual(await readBaseTypes(), before);
  });
});

describe("GET /event-base-types", () => {
  it("lists every base type, oldest first, enabled or not, without pages", async () => {
    const accessToken = await authenticateAs("VIEWER");
    const names = Array.from({ length: 120 }, (_, index) => `Base type ${index}`);
    const now = Date.now();
    await prisma.eventBaseType.createMany({
      data: names
        .map((name, index) => ({
          name,
          enabled: index % 2 === 0,
          defaultStartTime: new Date("1970-01-01T18:05:09.000Z"),
          defaultDurationInMinutes: index + 1,
          createdAt: new Date(now + index),
        }))
        .reverse(),
    });

    const response = await send("get", accessToken);

    assert.deepEqual(readList(response), [
      ...presetLines(),
      ...names.map((name, index) => `${name} 18:05:09 ${index + 1}${index % 2 === 0 ? "" : " (disabled)"}`),
    ]);

    const [oldest] = await readBaseTypes();

    assert.deepEqual(response.body.eventBaseTypes[0], {
      id: oldest!.id,
      name: "Marriage",
      enabled: true,
      defaultStartTime: "08:00:00",
      defaultDurationInMinutes: 240,
      createdAt: oldest!.createdAt.toISOString(),
      updatedAt: oldest!.updatedAt.toISOString(),
    });
  });
});

describe("POST /event-base-types", () => {
  it("adds an enabled base type at the end of the list", async () => {
    const accessToken = await authenticateAs("ADMIN");

    const response = await add(accessToken, { ...newBaseType, name: "  House\u200bwarming  " });

    assert.equal(response.status, 201, response.text);

    const stored = await prisma.eventBaseType.findFirstOrThrow({ where: { name: "Housewarming" } });

    assert.deepEqual(response.body, {
      eventBaseType: {
        id: stored.id,
        name: "Housewarming",
        enabled: true,
        defaultStartTime: "06:30:00",
        defaultDurationInMinutes: 90,
        createdAt: stored.createdAt.toISOString(),
        updatedAt: stored.updatedAt.toISOString(),
      },
    });
    assert.deepEqual(readList(await send("get", accessToken)), [...presetLines(), "Housewarming 06:30:00 90"]);
  });

  it("accepts the first and last values of a time and a length, and a time without seconds", async () => {
    const accessToken = await authenticateAs("ADMIN");

    for (const [name, defaultStartTime, defaultDurationInMinutes, storedTime] of [
      ["First", "00:00:00", 1, "00:00:00"],
      ["Last", "23:59:59", 59940, "23:59:59"],
      ["Short", "18:05", 60, "18:05:00"],
    ] as const) {
      const response = await add(accessToken, { name, defaultStartTime, defaultDurationInMinutes });

      assert.equal(response.status, 201, response.text);
      assert.equal(response.body.eventBaseType.defaultStartTime, storedTime);
      assert.equal(response.body.eventBaseType.defaultDurationInMinutes, defaultDurationInMinutes);
    }
  });

  it("refuses an invalid request and saves nothing", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const before = await readBaseTypes();
    const { name, defaultStartTime, defaultDurationInMinutes } = newBaseType;

    for (const [body, error] of [
      [undefined, "body must be an object."],
      [[newBaseType], "body must be an object."],
      [{ defaultStartTime, defaultDurationInMinutes }, "Event base type name must be a string."],
      [{ ...newBaseType, name: " \u200b " }, "Event base type name is required."],
      [{ ...newBaseType, name: "x".repeat(81) }, "Event base type name must be 80 characters or fewer."],
      [{ ...newBaseType, name: "House\0warming" }, "Event base type name must not contain control characters."],
      [{ name, defaultDurationInMinutes }, "defaultStartTime must be a string."],
      ...["24:00", "8:00", "08:60", "08:00:60", "8 AM", "2026-04-12T08:00:00.000Z"].map((time) => [
        { ...newBaseType, defaultStartTime: time },
        badTime,
      ]),
      [{ name, defaultStartTime }, badLength],
      ...[0, -60, 59941, 1.5, "240", null].map((length) => [
        { ...newBaseType, defaultDurationInMinutes: length },
        badLength,
      ]),
    ] as Array<[body: unknown, error: string]>) {
      assertRefused(await add(accessToken, body), 400, error);
    }

    assert.deepEqual(await readBaseTypes(), before);
  });

  it("refuses a name that is taken, ignoring capitals and outer spaces, even by a disabled base type", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await prisma.eventBaseType.update({ where: { id: await findId("Reception") }, data: { enabled: false } });
    const before = await readBaseTypes();

    for (const name of ["Marriage", "  mARRIAGE ", "reception"]) {
      assertRefused(await add(accessToken, { ...newBaseType, name }), 409, nameTaken);
    }

    assert.deepEqual(await readBaseTypes(), before);
  });

  it("adds one base type when two people add the same name at once", async () => {
    const accessToken = await authenticateAs("ADMIN");
    let pendingAdds: Promise<Response[]> | undefined;

    // Stops both from finishing until at least one of them is writing.
    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.$executeRaw`LOCK TABLE "EventBaseType" IN SHARE MODE`;
      pendingAdds = Promise.all([newBaseType.name, "HOUSEWARMING"].map((name) => add(accessToken, { ...newBaseType, name })));
      await waitForBlockedStatement('INSERT INTO "public"."EventBaseType"');
    });

    const [added, refused] = (await pendingAdds!).sort((a, b) => a.status - b.status);

    assert.equal(added!.status, 201, added!.text);
    assertRefused(refused!, 409, nameTaken);
    assert.equal(await prisma.eventBaseType.count(), presetNames.length + 1);
  });
});

describe("PATCH /event-base-types", () => {
  it("saves several base types, keeps what is left out, and lists them all, oldest first", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const before = await readBaseTypes();

    const response = await save(accessToken, {
      update: [
        { id: await findId("Birthday"), defaultStartTime: "18:30:00", defaultDurationInMinutes: 180, enabled: false },
        { id: await findId("Reception"), defaultStartTime: "19:00" },
        { id: await findId("Corporate Event"), defaultDurationInMinutes: 59940 },
        { id: await findId("Marriage"), enabled: false },
      ],
    });

    assert.deepEqual(
      readList(response),
      presetLines({
        Marriage: "08:00:00 240 (disabled)",
        Reception: "19:00:00 240",
        "Corporate Event": "08:00:00 59940",
        Birthday: "18:30:00 180 (disabled)",
      }),
    );
    assert.deepEqual((await send("get", accessToken)).body, response.body);

    const changedNames = ["Marriage", "Reception", "Corporate Event", "Birthday"];

    for (const [index, stored] of (await readBaseTypes()).entries()) {
      const { id, name, createdAt, updatedAt } = before[index]!;

      assert.deepEqual([stored.id, stored.name, stored.createdAt], [id, name, createdAt]);
      assert.equal(stored.updatedAt > updatedAt, changedNames.includes(name), name);
    }

    const enabled = await save(accessToken, { update: [{ id: await findId("Birthday"), enabled: true }] });

    assert.equal(readList(enabled).at(-1), "Birthday 18:30:00 180");
  });

  it("accepts 100 changes", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await prisma.eventBaseType.createMany({
      data: Array.from({ length: 100 }, (_, index) => ({
        ...newBaseType,
        id: `base-type-${index}`,
        name: `Base type ${index}`,
        defaultStartTime: new Date("1970-01-01T08:00:00.000Z"),
      })),
    });

    const update = Array.from({ length: 100 }, (_, index) => ({ id: `base-type-${index}`, enabled: false }));

    assert.equal((await save(accessToken, { update })).status, 200);
    assert.equal(await prisma.eventBaseType.count({ where: { enabled: false } }), 100);
  });

  it("refuses an invalid request, and saves none of its changes", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const before = await readBaseTypes();
    const id = await findId("Marriage");
    const valid = { id: await findId("Reception"), defaultStartTime: "19:00:00", enabled: false };
    const noChange = "At least one change must be provided.";
    const emptyItem = "At least one of defaultStartTime, defaultDurationInMinutes or enabled must be provided.";
    const rename = "An event base type can't be renamed.";

    for (const [body, status, error] of [
      [undefined, 400, "body must be an object."],
      [[valid], 400, "body must be an object."],
      [{}, 400, noChange],
      [{ update: [] }, 400, noChange],
      [{ update: null }, 400, "update must be an array."],
      [{ update: { ...valid } }, 400, "update must be an array."],
      [
        { update: Array.from({ length: 101 }, (_, index) => ({ id: `base-type-${index}`, enabled: true })) },
        400,
        "At most 100 changes can be saved at once.",
      ],
      [{ update: [valid, null] }, 400, "update[1] must be an object."],
      [{ update: [valid, { id }] }, 400, emptyItem],
      [{ update: [valid, { id, createdAt: "2026-04-12T10:00:00.000Z" }] }, 400, emptyItem],
      [{ update: [valid, { id, name: "Wedding" }] }, 400, rename],
      [{ update: [valid, { id, name: "Marriage", enabled: false }] }, 400, rename],
      [{ update: [valid, { id: ` ${valid.id} `, enabled: true }] }, 400, "Each event base type can be changed only once."],
      [{ update: [valid, { enabled: false }] }, 400, "eventBaseTypeId must be a string."],
      [{ update: [valid, { id: " ", enabled: false }] }, 400, "eventBaseTypeId is required."],
      [{ update: [valid, { id, enabled: "no" }] }, 400, "enabled must be a boolean."],
      [{ update: [valid, { id, defaultStartTime: "25:00" }] }, 400, badTime],
      [{ update: [valid, { id, defaultStartTime: null }] }, 400, "defaultStartTime must be a string."],
      ...[0, 59941, 1.5, "240", null].map((defaultDurationInMinutes) => [
        { update: [valid, { id, defaultDurationInMinutes }] },
        400,
        badLength,
      ]),
      [{ update: [valid, { id: "unknown", enabled: false }] }, 404, "Event base type not found."],
    ] as Array<[body: unknown, status: number, error: string]>) {
      assertRefused(await save(accessToken, body), status, error);
    }

    assert.deepEqual(await readBaseTypes(), before);
  });

  it("leaves the event types of a base type that it disables unchanged", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const id = await findId("Marriage");
    await prisma.eventType.create({ data: { name: "Church wedding", eventBaseTypeId: id, position: 1 } });
    await prisma.eventType.create({ data: { name: "Temple wedding", eventBaseTypeId: id, enabled: false } });
    const readEventTypes = () => prisma.eventType.findMany({ orderBy: { name: "asc" } });
    const before = await readEventTypes();

    const response = await save(accessToken, { update: [{ id, enabled: false }] });

    assert.deepEqual(readList(response), presetLines({ Marriage: "08:00:00 240 (disabled)" }));
    assert.deepEqual(await readEventTypes(), before);
  });

  // The other transaction takes A first. A save that locked them in another order would hold B by then, and the two
  // would wait for each other.
  it("locks the base types in the order of their ids", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const start = new Date("1970-01-01T08:00:00.000Z");
    let pendingSave: Promise<Response> | undefined;

    // B is stored first, so reading them without an order wouldn't happen to give the order of their ids.
    for (const id of ["b", "a"]) {
      await prisma.eventBaseType.create({ data: { ...newBaseType, id, name: id, defaultStartTime: start } });
    }

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.$queryRaw`SELECT 1 FROM "EventBaseType" WHERE "id" = 'a' FOR SHARE`;
      pendingSave = save(accessToken, {
        update: [
          { id: "b", defaultDurationInMinutes: 60 },
          { id: "a", defaultDurationInMinutes: 60 },
        ],
      });
      await waitForBlockedStatement('SELECT "id" FROM "EventBaseType"');
      await transactionClient.$queryRaw`SELECT 1 FROM "EventBaseType" WHERE "id" = 'b' FOR NO KEY UPDATE NOWAIT`;
    });

    const response = await pendingSave!;

    assert.equal(response.status, 200, response.text);
    assert.equal(await prisma.eventBaseType.count({ where: { defaultDurationInMinutes: 60 } }), 2);
  });
});
