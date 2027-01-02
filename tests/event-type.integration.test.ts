import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { eventTypeColors } from "../src/event-type/event-type.colors.js";
import type { EventTypeColor } from "../src/generated/prisma/enums.js";
import { prisma } from "../src/lib/prisma.js";
import {
  api,
  authenticateAs,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";

const nameTaken = "An Event Type with this name already exists. Please enter a different name.";
const baseTypeDisabled = "This event base type is disabled. Choose another.";
const onlyAdminChoosesColor = "Only an Admin can choose the colour of an event type.";

const send = async (method: "get" | "post" | "put" | "patch" | "delete", url: string, accessToken: string, body?: unknown) =>
  api[method](url)
    .set("Authorization", `Bearer ${accessToken}`)
    .send(body as object);

const list = (accessToken: string) => send("get", "/event-types", accessToken);
const add = (accessToken: string, body?: unknown) => send("post", "/event-types", accessToken, body);
const edit = (accessToken: string, id: string, body?: unknown) => send("put", `/event-types/${id}`, accessToken, body);
const save = (accessToken: string, body?: unknown) => send("patch", "/event-types", accessToken, body);

type Response = Awaited<ReturnType<typeof send>>;
type Listed = { name: string; enabled: boolean; position: number; eventBaseType: { name: string } };

const findBaseTypeId = async (name: string) => (await prisma.eventBaseType.findFirstOrThrow({ where: { name } })).id;
const disableBaseType = async (name: string) =>
  prisma.eventBaseType.update({ where: { id: await findBaseTypeId(name) }, data: { enabled: false } });

type EventTypeSeed = [id: string, baseType: string, position: number | null, enabled?: boolean];

// The id is the name in lower case. Each type is 1 second newer than the one before it.
const createEventTypes = async (...seeds: EventTypeSeed[]) => {
  for (const [index, [name, baseType, position, enabled = true]] of seeds.entries()) {
    await prisma.eventType.create({
      data: {
        id: name.toLowerCase(),
        name,
        enabled,
        position,
        eventBaseTypeId: await findBaseTypeId(baseType),
        createdAt: new Date(Date.UTC(2026, 3, 12, 10, 0, index)),
      },
    });
  }
};

const createABC = () => createEventTypes(["A", "Marriage", 1], ["B", "Reception", 2], ["C", "Birthday", 3]);

const readEventTypes = () => prisma.eventType.findMany({ orderBy: { id: "asc" } });
const readPositions = async () =>
  Object.fromEntries((await readEventTypes()).map(({ name, position }) => [name, position]));

const storeColor = (id: string, color: EventTypeColor) => prisma.eventType.update({ where: { id }, data: { color } });
const readStoredColors = async () => Object.fromEntries((await readEventTypes()).map(({ id, color }) => [id, color]));
const readShownColors = async (accessToken: string): Promise<Record<string, EventTypeColor>> =>
  Object.fromEntries(
    (await list(accessToken)).body.eventTypes.map(({ id, color }: { id: string; color: EventTypeColor }) => [id, color]),
  );

const assertRefused = (response: Response, status: number, error: string) => {
  assert.equal(response.status, status, `${error} ${response.text}`);
  assert.deepEqual(response.body, { error });
};

const toLine = ({ position, name, eventBaseType, enabled }: Listed) =>
  `${position} ${name}, ${eventBaseType.name}${enabled ? "" : " (disabled)"}`;

// Checks the whole list, with each event type as one line.
const assertList = (response: Response, lines: string[]) => {
  assert.equal(response.status, 200, response.text);
  assert.deepEqual(Object.keys(response.body), ["eventTypes"]);
  assert.deepEqual(response.body.eventTypes.map(toLine), lines);
};

setupIntegrationTestLifecycle();

describe("access to event types", () => {
  for (const role of ["ADMIN", "MANAGER"] as const) {
    it(`lets the role ${role} read, add and change them`, async () => {
      const accessToken = await authenticateAs(role);
      const body = { name: "Hindu Marriage", eventBaseTypeId: await findBaseTypeId("Marriage") };
      await createABC();

      assert.equal((await list(accessToken)).status, 200);
      assert.equal((await add(accessToken, body)).status, 201);
      assert.equal((await edit(accessToken, "a", { ...body, name: "Changed" })).status, 200);
      assert.equal((await save(accessToken, { order: ["b"] })).status, 200);
    });
  }

  it("lets a Viewer read them and change nothing", async () => {
    const accessToken = await authenticateAs("VIEWER");
    const body = { name: "Hindu Marriage", eventBaseTypeId: await findBaseTypeId("Marriage") };
    const denied = "You are not authorized to perform this action.";
    await createABC();
    const before = await readEventTypes();

    assertList(await list(accessToken), ["1 A, Marriage", "2 B, Reception", "3 C, Birthday"]);
    assertRefused(await add(accessToken, body), 403, denied);
    assertRefused(await edit(accessToken, "a", body), 403, denied);
    assertRefused(await save(accessToken, { order: ["b"] }), 403, denied);
    assert.deepEqual(await readEventTypes(), before);
  });

  it("has no route that deletes one, and none for default booking configurations", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id: eventTypeId } = await prisma.eventType.create({ data: { name: "Wedding" } });
    const configuration = await prisma.defaultBookingConfiguration.create({ data: { eventTypeId } });
    const body = { eventTypeId, defaultStartTime: "09:30", defaultDurationInMinutes: 60 };

    for (const [method, url] of [
      ["delete", `/event-types/${eventTypeId}`],
      ["get", `/event-types/${eventTypeId}`],
      ["get", "/default-booking-configurations"],
      ["put", `/default-booking-configurations/${configuration.id}`],
    ] as const) {
      assert.equal((await send(method, url, accessToken, method === "put" ? body : undefined)).status, 404, `${method} ${url}`);
    }

    assert.equal(await prisma.eventType.count(), 1);
    assert.deepEqual(await prisma.defaultBookingConfiguration.findMany(), [configuration]);
  });
});

describe("GET /event-types", () => {
  it("lists them by stored position, then those without one, oldest first, and counts the places from 1", async () => {
    const accessToken = await authenticateAs("VIEWER");
    await createEventTypes(
      ["Newer", "Birthday", null],
      ["Last", "Marriage", 9],
      ["Second", "Reception", 4],
      ["First", "Marriage", 2, false],
      ["Third", "Corporate Event", 4],
      ["Newest", "Marriage", null],
    );
    await prisma.eventType.create({
      data: { id: "older", name: "Older", createdAt: new Date("2026-04-01T10:00:00.000Z") },
    });
    // Same time as Newest, so the id decides.
    await prisma.eventType.create({
      data: { id: "newest-2", name: "Newest 2", createdAt: new Date(Date.UTC(2026, 3, 12, 10, 0, 5)) },
    });

    assertList(await list(accessToken), [
      "1 First, Marriage (disabled)",
      "2 Second, Reception",
      "3 Third, Corporate Event",
      "4 Last, Marriage",
      "5 Older, Other Functions",
      "6 Newer, Birthday",
      "7 Newest, Marriage",
      "8 Newest 2, Other Functions",
    ]);
  });

  it("lists all of them without pages, each with its base type", async () => {
    const accessToken = await authenticateAs("VIEWER");
    const baseType = await prisma.eventBaseType.update({
      where: { id: await findBaseTypeId("Reception") },
      data: { enabled: false, defaultStartTime: new Date("1970-01-01T18:30:00.000Z"), defaultDurationInMinutes: 180 },
    });
    await prisma.eventType.createMany({
      data: Array.from({ length: 120 }, (_, index) => ({
        id: `type-${index}`,
        name: `Type ${index}`,
        position: index + 1,
        eventBaseTypeId: baseType.id,
      })),
    });
    const first = await prisma.eventType.findUniqueOrThrow({ where: { id: "type-0" } });

    const response = await send("get", "/event-types?limit=1", accessToken);

    assertList(response, Array.from({ length: 120 }, (_, index) => `${index + 1} Type ${index}, Reception`));
    assert.deepEqual(response.body.eventTypes[0], {
      id: "type-0",
      name: "Type 0",
      enabled: true,
      position: 1,
      color: "PINK",
      eventBaseType: {
        id: baseType.id,
        name: "Reception",
        enabled: false,
        defaultStartTime: "18:30:00",
        defaultDurationInMinutes: 180,
        createdAt: baseType.createdAt.toISOString(),
        updatedAt: baseType.updatedAt.toISOString(),
      },
      createdAt: first.createdAt.toISOString(),
      updatedAt: first.updatedAt.toISOString(),
    });
  });
});

describe("POST /event-types", () => {
  it("adds an enabled event type at the end, and returns it as the list does", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const eventBaseTypeId = await findBaseTypeId("Marriage");

    const first = await add(accessToken, { name: "  Hindu\u200b Marriage  ", eventBaseTypeId });
    const second = await add(accessToken, { name: "Church wedding", eventBaseTypeId });

    for (const response of [first, second]) {
      assert.equal(response.status, 201, response.text);
      assert.deepEqual(Object.keys(response.body), ["eventType"]);
    }

    const listed = await list(accessToken);

    assertList(listed, ["1 Hindu Marriage, Marriage", "2 Church wedding, Marriage"]);
    assert.deepEqual(listed.body.eventTypes, [first.body.eventType, second.body.eventType]);
    assert.deepEqual(await readPositions(), { "Hindu Marriage": 1, "Church wedding": 2 });
  });

  it("numbers the types that have no position, or one out of line", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createEventTypes(["A", "Marriage", null], ["B", "Marriage", 7], ["C", "Marriage", 7]);

    const response = await add(accessToken, { name: "D", eventBaseTypeId: await findBaseTypeId("Marriage") });

    assert.equal(response.body.eventType.position, 4, response.text);
    assert.deepEqual(await readPositions(), { A: 3, B: 1, C: 2, D: 4 });
  });
});

describe("PUT /event-types/:id", () => {
  it("changes the name and the base type, and keeps the place and the switch", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createEventTypes(["A", "Marriage", 1], ["B", "Marriage", 2, false], ["C", "Marriage", 3]);
    const eventBaseTypeId = await findBaseTypeId("Birthday");

    const response = await edit(accessToken, "b", { name: " First birthday ", eventBaseTypeId, position: 1, enabled: true });
    const listed = await list(accessToken);

    assert.equal(response.status, 200, response.text);
    assert.deepEqual(response.body, { eventType: listed.body.eventTypes[1] });
    assertList(listed, ["1 A, Marriage", "2 First birthday, Birthday (disabled)", "3 C, Marriage"]);
  });

  it("changes the fields that are sent, and keeps those that are left out", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createABC();
    await storeColor("b", "VIOLET");
    await disableBaseType("Reception");

    for (const [changes, line, color] of [
      [{}, "2 B, Reception", "VIOLET"],
      [{ name: "Renamed" }, "2 Renamed, Reception", "VIOLET"],
      [{ color: "ORANGE" }, "2 Renamed, Reception", "ORANGE"],
      [{ eventBaseTypeId: await findBaseTypeId("Birthday") }, "2 Renamed, Birthday", "ORANGE"],
    ] as const) {
      const response = await edit(accessToken, "b", changes);

      assert.equal(response.status, 200, response.text);
      assert.deepEqual([toLine(response.body.eventType), response.body.eventType.color], [line, color]);
      assertList(await list(accessToken), ["1 A, Marriage", line, "3 C, Birthday"]);
    }
  });

  it("numbers the types that have no position", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createEventTypes(["A", "Marriage", null], ["B", "Marriage", 1]);

    const response = await edit(accessToken, "a", { name: "A", eventBaseTypeId: await findBaseTypeId("Marriage") });

    assert.equal(response.body.eventType.position, 2, response.text);
    assert.deepEqual(await readPositions(), { A: 2, B: 1 });
  });

  it("answers 404 for an unknown event type", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const body = { name: "A", eventBaseTypeId: await findBaseTypeId("Marriage") };

    assertRefused(await edit(accessToken, "unknown", body), 404, "Event type not found.");
  });
});

describe("the name, base type and colour of an event type", () => {
  it("are checked on add and edit", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const eventBaseTypeId = await findBaseTypeId("Marriage");
    const valid = { name: "Hindu Marriage", eventBaseTypeId };
    const unknownColor = `color must be one of ${eventTypeColors.join(", ")}.`;
    await createABC();
    const before = await readEventTypes();

    for (const [body, status, error] of [
      [undefined, 400, "body must be an object."],
      [[valid], 400, "body must be an object."],
      [{ ...valid, name: null }, 400, "Event type name must be a string."],
      [{ ...valid, name: " \u200b " }, 400, "Event type name is required."],
      [{ ...valid, name: "x".repeat(81) }, 400, "Event type name must be 80 characters or fewer."],
      [{ ...valid, name: "Hindu\0Marriage" }, 400, "Event type name must not contain control characters."],
      [{ ...valid, eventBaseTypeId: null }, 400, "eventBaseTypeId is required."],
      [{ ...valid, eventBaseTypeId: " " }, 400, "eventBaseTypeId is required."],
      [{ ...valid, eventBaseTypeId: 7 }, 400, "eventBaseTypeId must be a string."],
      [{ ...valid, color: null }, 400, unknownColor],
      [{ ...valid, color: "" }, 400, unknownColor],
      [{ ...valid, color: "pink" }, 400, unknownColor],
      [{ ...valid, color: ["PINK"] }, 400, unknownColor],
      [{ ...valid, eventBaseTypeId: "unknown" }, 404, "Event base type not found."],
    ] as Array<[body: unknown, status: number, error: string]>) {
      assertRefused(await add(accessToken, body), status, error);
      assertRefused(await edit(accessToken, "a", body), status, error);
    }

    assertRefused(await add(accessToken, { eventBaseTypeId }), 400, "Event type name must be a string.");
    assertRefused(await add(accessToken, { name: valid.name }), 400, "eventBaseTypeId is required.");
    assert.deepEqual(await readEventTypes(), before);
  });

  it("can't take a name that is used under any base type, ignoring capitals, even by a disabled type", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const eventBaseTypeId = await findBaseTypeId("Birthday");
    await createEventTypes(["Hindu Marriage", "Marriage", 1, false], ["Other", "Birthday", 2]);
    const before = await readEventTypes();

    for (const name of ["Hindu Marriage", "hindu marriage", " HINDU MARRIAGE "]) {
      assertRefused(await add(accessToken, { name, eventBaseTypeId }), 409, nameTaken);
      assertRefused(await edit(accessToken, "other", { name, eventBaseTypeId }), 409, nameTaken);
    }

    assert.deepEqual(await readEventTypes(), before);
  });

  it("can keep the own name, or change only its capitals", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const eventBaseTypeId = await findBaseTypeId("Reception");
    await createEventTypes(["Wedding", "Marriage", 1]);

    for (const name of ["Wedding", "WEDDING"]) {
      const response = await edit(accessToken, "wedding", { name, eventBaseTypeId });

      assert.equal(response.status, 200, response.text);
      assert.equal(toLine(response.body.eventType), `1 ${name}, Reception`);
    }
  });

  it("can't move to a disabled base type, but can keep one", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id: eventBaseTypeId } = await disableBaseType("Marriage");
    await createABC();
    const before = await readEventTypes();

    assertRefused(await add(accessToken, { name: "New", eventBaseTypeId }), 400, baseTypeDisabled);
    assertRefused(await edit(accessToken, "b", { name: "B", eventBaseTypeId }), 409, baseTypeDisabled);
    assert.deepEqual(await readEventTypes(), before);

    const kept = await edit(accessToken, "a", { name: "Renamed", eventBaseTypeId });

    assert.equal(kept.status, 200, kept.text);
    assert.equal(toLine(kept.body.eventType), "1 Renamed, Marriage");
  });
});

describe("the colour of an event type", () => {
  // The position runs against the age, and two types are of the same age, so only their ids can order those.
  const createThirteen = () =>
    prisma.eventType.createMany({
      data: Array.from({ length: 13 }, (_, index) => ({
        id: `type-${String(index).padStart(2, "0")}`,
        name: `Type ${index}`,
        position: 13 - index,
        createdAt: new Date(Date.UTC(2026, 3, 12, 10, 0, index === 5 ? 4 : index)),
      })).reverse(),
    });
  const colorsByAge = Object.fromEntries(
    [...eventTypeColors, "PINK"].map((color, index) => [`type-${String(index).padStart(2, "0")}`, color]),
  );

  for (const [change, send] of [
    ["POST", async (accessToken) => add(accessToken, { name: "New", eventBaseTypeId: await findBaseTypeId("Marriage") })],
    [
      "PUT",
      async (accessToken) =>
        edit(accessToken, "type-03", { name: "Changed", eventBaseTypeId: await findBaseTypeId("Marriage") }),
    ],
    ["PATCH", (accessToken) => save(accessToken, { order: ["type-07"] })],
  ] as Array<[change: string, send: (accessToken: string) => Promise<Response>]>) {
    it(`goes by age while none is stored, and the first ${change} stores it for every type`, async () => {
      const accessToken = await authenticateAs("MANAGER");
      await createThirteen();

      assert.deepEqual(await readShownColors(accessToken), colorsByAge);
      assert.deepEqual(new Set(Object.values(await readStoredColors())), new Set([null]));

      const response = await send(accessToken);
      assert.ok(response.ok, response.text);

      // PINK is used twice by then, so an added type gets the colour after it.
      const added = change === "POST" ? { [response.body.eventType.id]: "DARK_TEAL" } : {};
      assert.deepEqual(await readStoredColors(), { ...colorsByAge, ...added });
      assert.deepEqual(await readShownColors(accessToken), { ...colorsByAge, ...added });
    });
  }

  it("stays when another type takes it", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createEventTypes(["A", "Marriage", 1], ["X", "Marriage", 2]);
    await storeColor("a", "PINK");
    assert.deepEqual(await readShownColors(accessToken), { a: "PINK", x: "DARK_TEAL" });

    const response = await edit(accessToken, "a", {
      name: "A",
      eventBaseTypeId: await findBaseTypeId("Marriage"),
      color: "DARK_TEAL",
    });

    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.eventType.color, "DARK_TEAL");
    assert.deepEqual(await readStoredColors(), { a: "DARK_TEAL", x: "DARK_TEAL" });
    assert.deepEqual(await readShownColors(accessToken), { a: "DARK_TEAL", x: "DARK_TEAL" });
  });

  it("is free, or the least used, for an added type without one, and counts disabled types", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventBaseTypeId = await findBaseTypeId("Marriage");
    await createEventTypes(["A", "Marriage", 1, false], ["B", "Marriage", 2]);
    await storeColor("a", "DARK_TEAL");

    const response = await add(accessToken, { name: "New", eventBaseTypeId });

    assert.equal(response.status, 201, response.text);
    assert.equal(response.body.eventType.color, "LIGHT_BLUE");
    assert.deepEqual(await readStoredColors(), {
      a: "DARK_TEAL",
      b: "PINK",
      [response.body.eventType.id]: "LIGHT_BLUE",
    });
  });

  it("can be chosen by an Admin for an added type, even one that is used", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const eventBaseTypeId = await findBaseTypeId("Marriage");
    await createEventTypes(["A", "Marriage", 1]);

    const response = await add(accessToken, { name: "New", eventBaseTypeId, color: "PINK" });

    assert.equal(response.status, 201, response.text);
    assert.equal(response.body.eventType.color, "PINK");
    assert.deepEqual(await readStoredColors(), { a: "PINK", [response.body.eventType.id]: "PINK" });
  });

  it("can't be chosen by a Manager for an added type, not even a free one", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventBaseTypeId = await findBaseTypeId("Marriage");
    await createABC();
    const before = await readEventTypes();

    for (const color of ["DARK_RED", "PINK"]) {
      assertRefused(await add(accessToken, { name: "New", eventBaseTypeId, color }), 403, onlyAdminChoosesColor);
    }

    assert.deepEqual(await readEventTypes(), before);
  });

  it("stays when an edit leaves it out or sends it back, and only an Admin can change it", async () => {
    const admin = await authenticateAs("ADMIN");
    const manager = await authenticateAs("MANAGER");
    const eventBaseTypeId = await findBaseTypeId("Marriage");
    await createEventTypes(["A", "Marriage", 1], ["B", "Marriage", 2]);
    await storeColor("a", "VIOLET");
    const before = await readEventTypes();

    for (const [id, color] of [["a", "ORANGE"], ["b", "ORANGE"]] as const) {
      assertRefused(await edit(manager, id, { name: "Refused", eventBaseTypeId, color }), 403, onlyAdminChoosesColor);
    }
    assert.deepEqual(await readEventTypes(), before);

    // B has no stored colour yet and is shown with PINK.
    for (const [accessToken, id, sent, kept] of [
      [manager, "b", { color: "PINK" }, "PINK"],
      [manager, "a", { color: "VIOLET" }, "VIOLET"],
      [manager, "a", {}, "VIOLET"],
      [admin, "a", {}, "VIOLET"],
      [admin, "a", { color: "ORANGE" }, "ORANGE"],
      [admin, "a", { color: "ORANGE" }, "ORANGE"],
    ] as const) {
      const name = `Renamed ${crypto.randomUUID()}`;
      const response = await edit(accessToken, id, { name, eventBaseTypeId, ...sent });

      assert.equal(response.status, 200, response.text);
      assert.deepEqual([response.body.eventType.name, response.body.eventType.color], [name, kept]);
      assert.equal((await readStoredColors())[id], kept);
    }
  });

  it("stays when the order and the switches change", async () => {
    const accessToken = await authenticateAs("MANAGER");
    await createABC();
    await storeColor("a", "GREEN");
    await storeColor("c", "GREEN");
    const colors = { a: "GREEN", b: "PINK", c: "GREEN" };

    const response = await save(accessToken, { order: ["c", "b", "a"], update: [{ id: "a", enabled: false }] });

    assert.equal(response.status, 200, response.text);
    assert.deepEqual(await readStoredColors(), colors);
    assert.deepEqual(await readShownColors(accessToken), colors);
  });
});

describe("PATCH /event-types", () => {
  it("saves the order and the switches together", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createEventTypes(["A", "Marriage", 1], ["B", "Reception", 2, false], ["C", "Birthday", 3]);
    const before = await readEventTypes();

    const response = await save(accessToken, {
      order: ["c", "a", "b"],
      update: [
        { id: "a", enabled: false },
        { id: "b", enabled: true },
      ],
    });

    assertList(response, ["1 C, Birthday", "2 A, Marriage (disabled)", "3 B, Reception"]);
    assert.deepEqual((await list(accessToken)).body, response.body);
    assert.deepEqual(await readPositions(), { A: 2, B: 3, C: 1 });

    for (const [index, { name, createdAt, updatedAt }] of (await readEventTypes()).entries()) {
      assert.deepEqual(createdAt, before[index]!.createdAt, name);
      assert.ok(updatedAt > before[index]!.updatedAt, name);
      assert.ok(updatedAt.getTime() < Date.now() + 60_000, `${name} was updated in the future`);
    }
  });

  it("puts the types missing from the order after the listed ones, in their present order", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createEventTypes(
      ["A", "Marriage", 4],
      ["B", "Marriage", 3],
      ["C", "Marriage", 2],
      ["D", "Marriage", 1],
      ["E", "Marriage", null],
    );

    assertList(await save(accessToken, { order: ["e", "b"] }), [
      "1 E, Marriage",
      "2 B, Marriage",
      "3 D, Marriage",
      "4 C, Marriage",
      "5 A, Marriage",
    ]);
    assert.deepEqual(await readPositions(), { A: 5, B: 2, C: 4, D: 3, E: 1 });
  });

  it("keeps the place of a type that it disables, and numbers those without a position", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createEventTypes(["A", "Marriage", null], ["B", "Marriage", 1], ["C", "Marriage", 2]);

    assertList(await save(accessToken, { update: [{ id: "b", enabled: false }] }), [
      "1 B, Marriage (disabled)",
      "2 C, Marriage",
      "3 A, Marriage",
    ]);
    assert.deepEqual(await readPositions(), { A: 3, B: 1, C: 2 });
  });

  it("orders more than 100 types", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const ids = Array.from({ length: 150 }, (_, index) => `type-${index}`);
    await prisma.eventType.createMany({ data: ids.map((id, index) => ({ id, name: id, position: index + 1 })) });
    const order = [...ids].reverse();

    const response = await save(accessToken, { order, update: ids.map((id) => ({ id, enabled: false })) });

    assertList(response, order.map((id, index) => `${index + 1} ${id}, Other Functions (disabled)`));
  });

  it("refuses an invalid request, and saves none of its changes", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const order = ["c", "b", "a"];
    const update = [{ id: "a", enabled: false }];
    const noChange = "At least one change must be provided.";
    const changedTwice = "Each event type can be changed only once.";
    await createABC();
    const before = await readEventTypes();

    for (const [body, status, error] of [
      [undefined, 400, "body must be an object."],
      [order, 400, "body must be an object."],
      [{}, 400, noChange],
      [{ order: [], update: [] }, 400, noChange],
      [{ order: null, update }, 400, "order must be an array."],
      [{ order, update: { id: "a" } }, 400, "update must be an array."],
      [{ order: ["c", 7], update }, 400, "order[1] must be a string."],
      [{ order: ["c", " "], update }, 400, "order[1] is required."],
      [{ order, update: [null] }, 400, "update[0] must be an object."],
      [{ order, update: [{ enabled: false }] }, 400, "eventTypeId must be a string."],
      [{ order, update: [...update, { id: "b" }] }, 400, "enabled must be a boolean."],
      [{ order, update: [...update, { id: "b", enabled: "no" }] }, 400, "enabled must be a boolean."],
      [{ order: [...order, " a "], update }, 400, changedTwice],
      [{ order, update: [...update, { id: " a ", enabled: true }] }, 400, changedTwice],
      [{ order: [...order, "unknown"], update }, 404, "Event type not found."],
      [{ order, update: [...update, { id: "unknown", enabled: false }] }, 404, "Event type not found."],
    ] as Array<[body: unknown, status: number, error: string]>) {
      assertRefused(await save(accessToken, body), status, error);
    }

    assert.deepEqual(await readEventTypes(), before);
  });
});

describe("event type changes at the same time", () => {
  const lockEventTypes = 'SELECT "id" FROM "EventType"';

  // Holds every event type until both requests are waiting, so that neither finishes before the other starts.
  const sendTogether = async (first: () => Promise<Response>, second: () => Promise<Response>) => {
    const responses: Array<Promise<Response>> = [];

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.$queryRaw`SELECT 1 FROM "EventType" FOR SHARE`;
      responses.push(first());
      await waitForBlockedStatement(lockEventTypes);
      responses.push(second());
      await waitForBlockedStatement("SELECT pg_advisory_xact_lock");
    });

    return Promise.all(responses);
  };

  it("give two added types different places", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const eventBaseTypeId = await findBaseTypeId("Marriage");
    await createABC();

    const responses = await sendTogether(
      () => add(accessToken, { name: "D", eventBaseTypeId }),
      () => add(accessToken, { name: "E", eventBaseTypeId }),
    );

    assert.deepEqual(
      responses.map(({ status, body }) => [status, body.eventType?.name, body.eventType?.position]),
      [
        [201, "D", 4],
        [201, "E", 5],
      ],
    );
    assert.deepEqual(await readPositions(), { A: 1, B: 2, C: 3, D: 4, E: 5 });
  });

  it("give two added types different colours", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventBaseTypeId = await findBaseTypeId("Marriage");
    await createABC();

    const responses = await sendTogether(
      () => add(accessToken, { name: "D", eventBaseTypeId }),
      () => add(accessToken, { name: "E", eventBaseTypeId }),
    );

    assert.deepEqual(
      responses.map(({ status, body }) => [status, body.eventType?.color]),
      [
        [201, "DARK_RED"],
        [201, "OLIVE"],
      ],
    );
  });

  it("keep the colour that an Admin chooses while a Manager changes the name", async () => {
    const admin = await authenticateAs("ADMIN");
    const manager = await authenticateAs("MANAGER");
    const eventBaseTypeId = await findBaseTypeId("Marriage");
    await createABC();

    const responses = await sendTogether(
      () => edit(admin, "a", { name: "A", eventBaseTypeId, color: "VIOLET" }),
      () => edit(manager, "a", { name: "Renamed", eventBaseTypeId }),
    );

    assert.deepEqual(
      responses.map(({ status, body }) => [status, body.eventType?.name, body.eventType?.color]),
      [
        [200, "A", "VIOLET"],
        [200, "Renamed", "VIOLET"],
      ],
    );
  });

  it("keep both the name and the base type when two people change one each", async () => {
    const accessToken = await authenticateAs("MANAGER");
    const eventBaseTypeId = await findBaseTypeId("Birthday");
    await createABC();

    const responses = await sendTogether(
      () => edit(accessToken, "a", { eventBaseTypeId }),
      () => edit(accessToken, "a", { name: "Renamed" }),
    );

    assert.deepEqual(
      responses.map(({ status, body }) => [status, toLine(body.eventType)]),
      [
        [200, "1 A, Birthday"],
        [200, "1 Renamed, Birthday"],
      ],
    );
  });

  it("add one type when both add the same name", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const eventBaseTypeId = await findBaseTypeId("Marriage");
    await createABC();

    const [added, refused] = await sendTogether(
      () => add(accessToken, { name: "Wedding", eventBaseTypeId }),
      () => add(accessToken, { name: "WEDDING", eventBaseTypeId }),
    );

    assert.equal(added!.status, 201, added!.text);
    assertRefused(refused!, 409, nameTaken);
    assert.equal(await prisma.eventType.count(), 4);
  });

  for (const first of ["add", "reorder"] as const) {
    it(`keep both an added type and a new order, when the ${first} comes first`, async () => {
      const accessToken = await authenticateAs("ADMIN");
      const eventBaseTypeId = await findBaseTypeId("Marriage");
      await createABC();
      const requests = {
        add: () => add(accessToken, { name: "D", eventBaseTypeId }),
        reorder: () => save(accessToken, { order: ["c", "b", "a"], update: [{ id: "b", enabled: false }] }),
      };

      const responses = await sendTogether(requests[first], requests[first === "add" ? "reorder" : "add"]);

      assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 201]);
      assertList(await list(accessToken), [
        "1 C, Birthday",
        "2 B, Reception (disabled)",
        "3 A, Marriage",
        "4 D, Marriage",
      ]);
      assert.deepEqual(await readPositions(), { A: 3, B: 2, C: 1, D: 4 });
    });
  }

  it("refuse a base type that is disabled while they run", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const eventBaseTypeId = await findBaseTypeId("Marriage");
    await createEventTypes(["B", "Reception", 1]);
    const before = await readEventTypes();

    for (const [change, status] of [
      [() => add(accessToken, { name: "New", eventBaseTypeId }), 400],
      [() => edit(accessToken, "b", { name: "B", eventBaseTypeId }), 409],
    ] as const) {
      let pendingChange: Promise<Response> | undefined;
      await prisma.eventBaseType.update({ where: { id: eventBaseTypeId }, data: { enabled: true } });

      await prisma.$transaction(async (transactionClient) => {
        await transactionClient.eventBaseType.update({ where: { id: eventBaseTypeId }, data: { enabled: false } });
        pendingChange = change();
        await waitForBlockedStatement('SELECT "id", "enabled" FROM "EventBaseType"');
      });

      assertRefused(await pendingChange!, status, baseTypeDisabled);
    }

    assert.deepEqual(await readEventTypes(), before);
  });

  // The other transaction takes A first. A save that locked them in another order would hold B by then, and the two
  // would wait for each other.
  it("lock the event types in the order of their ids", async () => {
    const accessToken = await authenticateAs("ADMIN");
    let pendingSave: Promise<Response> | undefined;

    // B is stored first, so reading them without an order wouldn't happen to give the order of their ids.
    await createEventTypes(["B", "Marriage", 1], ["A", "Marriage", 2]);

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.$queryRaw`SELECT 1 FROM "EventType" WHERE "id" = 'a' FOR SHARE`;
      pendingSave = save(accessToken, { update: [{ id: "b", enabled: false }] });
      await waitForBlockedStatement(lockEventTypes);
      await transactionClient.$queryRaw`SELECT 1 FROM "EventType" WHERE "id" = 'b' FOR NO KEY UPDATE NOWAIT`;
    });

    assertList(await pendingSave!, ["1 B, Marriage (disabled)", "2 A, Marriage"]);
  });
});
