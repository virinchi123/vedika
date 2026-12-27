import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { prisma } from "../src/lib/prisma.js";
import {
  api,
  authenticateAs,
  createTestUser,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

const send = (method: "get" | "head" | "post" | "put" | "delete", url: string, accessToken: string, body?: object) =>
  api[method](url).set("Authorization", `Bearer ${accessToken}`).send(body);

const readCategories = () =>
  prisma.serviceCategory.findMany({ orderBy: { id: "asc" }, include: { vendorAssignments: { orderBy: { id: "asc" } } } });

const conflictBody = { error: "A service category with this name already exists." };

const invalidNames: Array<[name: unknown, error: string]> = [
  [undefined, "Service category name must be a string."],
  [null, "Service category name must be a string."],
  [7, "Service category name must be a string."],
  ["", "Service category name is required."],
  [" \n ", "Service category name is required."],
  [" \u200b\ufeff ", "Service category name is required."],
  ["x".repeat(81), "Service category name must be 80 characters or fewer."],
  ["Light\0ing", "Service category name must not contain control characters."],
];

describe("access to the service categories API", () => {
  const requests = (id: string) =>
    [
      ["get", "/service-categories", undefined],
      ["get", "/service-categories?limit=invalid", undefined],
      ["head", "/service-categories", undefined],
      ["post", "/service-categories", { name: "Sound" }],
      ["post", "/service-categories", {}],
      ["put", `/service-categories/${id}`, { name: "Sound", enabled: false }],
      ["put", "/service-categories/unknown", {}],
    ] as const;

  it("needs a token", async () => {
    const { id } = await prisma.serviceCategory.create({ data: { name: "Lighting" } });
    const before = await readCategories();

    for (const [method, url, body] of requests(id)) {
      const response = await api[method](url).send(body);

      assert.equal(response.status, 401, `${method} ${url}`);
    }

    assert.deepEqual(await readCategories(), before);
  });

  for (const [caller, authenticate] of [
    ["a Manager", () => authenticateAs("MANAGER")],
    ["a Viewer", () => authenticateAs("VIEWER")],
    ["a user without a role", () => authenticateAs()],
  ] as const) {
    it(`is denied to ${caller}`, async () => {
      const accessToken = await authenticate();
      const { id } = await prisma.serviceCategory.create({ data: { name: "Lighting" } });
      const before = await readCategories();

      for (const [method, url, body] of requests(id)) {
        const response = await send(method, url, accessToken, body);

        assert.equal(response.status, 403, `${method} ${url}`);

        if (method !== "head") {
          assert.deepEqual(response.body, { error: "You are not authorized to perform this action." });
        }
      }

      assert.deepEqual(await readCategories(), before);
    });
  }

  it("has no way to delete a category", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id } = await prisma.serviceCategory.create({ data: { name: "Lighting" } });

    assert.equal((await send("delete", `/service-categories/${id}`, accessToken)).status, 404);
    assert.equal(await prisma.serviceCategory.count(), 1);
  });
});

describe("GET /service-categories", () => {
  it("pages through enabled and disabled categories, newest first", async () => {
    const accessToken = await authenticateAs("ADMIN");

    for (const [name, enabled, day] of [
      ["Lighting", true, "10"],
      ["Sound", false, "11"],
      ["Catering", true, "12"],
    ] as const) {
      await prisma.serviceCategory.create({
        data: { name, enabled, createdAt: new Date(`2026-04-${day}T10:00:00.000Z`) },
      });
    }

    const firstPage = await send("get", "/service-categories?limit=2", accessToken);

    assert.equal(firstPage.status, 200);
    assert.deepEqual(Object.keys(firstPage.body).sort(), ["pageInfo", "serviceCategories"]);
    assert.deepEqual(
      firstPage.body.serviceCategories.map(({ name, enabled }: { name: string; enabled: boolean }) => [name, enabled]),
      [
        ["Catering", true],
        ["Sound", false],
      ],
    );
    assert.deepEqual(Object.keys(firstPage.body.serviceCategories[0]).sort(), [
      "createdAt",
      "enabled",
      "id",
      "name",
      "updatedAt",
    ]);
    assert.equal(firstPage.body.pageInfo.limit, 2);
    assert.equal(firstPage.body.pageInfo.hasNextPage, true);

    const lastPage = await send(
      "get",
      `/service-categories?limit=2&cursor=${firstPage.body.pageInfo.nextCursor}`,
      accessToken,
    );

    assert.equal(lastPage.status, 200);
    assert.deepEqual(
      lastPage.body.serviceCategories.map(({ name }: { name: string }) => name),
      ["Lighting"],
    );
    assert.deepEqual(lastPage.body.pageInfo, { limit: 2, hasNextPage: false, nextCursor: null });
  });
});

describe("POST /service-categories", () => {
  it("creates an enabled category with a trimmed name", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const response = await send("post", "/service-categories", accessToken, { name: "  Lighting  " });

    assert.equal(response.status, 201);
    assert.deepEqual(Object.keys(response.body), ["serviceCategory"]);

    const { id, createdAt, updatedAt, ...rest } = response.body.serviceCategory;

    assert.deepEqual(rest, { name: "Lighting", enabled: true });
    assert.deepEqual(await readCategories(), [
      {
        id,
        name: "Lighting",
        enabled: true,
        createdAt: new Date(createdAt),
        updatedAt: new Date(updatedAt),
        vendorAssignments: [],
      },
    ]);
  });

  it("accepts 80 characters, not counting the spaces around them", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const name = "x".repeat(80);
    const response = await send("post", "/service-categories", accessToken, { name: ` ${name} ` });

    assert.equal(response.status, 201);
    assert.equal(response.body.serviceCategory.name, name);
  });

  it("rejects an invalid name", async () => {
    const accessToken = await authenticateAs("ADMIN");

    for (const [name, error] of invalidNames) {
      const response = await send("post", "/service-categories", accessToken, { name });

      assert.equal(response.status, 400, error);
      assert.deepEqual(response.body, { error });
    }

    assert.equal(await prisma.serviceCategory.count(), 0);
  });

  it("rejects a name that is already used, in any case", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await prisma.serviceCategory.create({ data: { name: "Lighting" } });

    for (const name of ["Lighting", "lighting", " LIGHTING "]) {
      const response = await send("post", "/service-categories", accessToken, { name });

      assert.equal(response.status, 409, name);
      assert.deepEqual(response.body, conflictBody);
    }

    assert.equal(await prisma.serviceCategory.count(), 1);
  });

  it("treats names that look the same as the same name", async () => {
    const accessToken = await authenticateAs("ADMIN");

    for (const [name, storedName, lookAlikes] of [
      ["Cafe\u0301", "Caf\u00e9", ["Caf\u00e9", "Cafe\u0301"]],
      ["Light\u200bing\ufeff", "Lighting", ["Lighting", "\u200bLighting", "Ligh\ufeffting"]],
    ] as const) {
      const response = await send("post", "/service-categories", accessToken, { name });

      assert.equal(response.status, 201);
      assert.equal(response.body.serviceCategory.name, storedName);

      for (const lookAlike of lookAlikes) {
        const conflict = await send("post", "/service-categories", accessToken, { name: lookAlike });

        assert.equal(conflict.status, 409, JSON.stringify(lookAlike));
        assert.deepEqual(conflict.body, conflictBody);
      }
    }
  });

  it("keeps the zero-width joiners that Indic text needs", async () => {
    const accessToken = await authenticateAs("ADMIN");

    for (const name of ["\u0c30\u0c4d\u200c\u0c15", "\u0d28\u0d4d\u200d"]) {
      const response = await send("post", "/service-categories", accessToken, { name });

      assert.equal(response.status, 201);
      assert.equal(response.body.serviceCategory.name, name);
    }
  });
});

describe("PUT /service-categories/:id", () => {
  it("renames, disables and enables a category, keeping its id and vendor assignments", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const vendors = [await createTestUser(), await createTestUser()];
    const { id } = await prisma.serviceCategory.create({
      data: { name: "Lighting", vendorAssignments: { create: vendors.map((vendor) => ({ userId: vendor.id })) } },
    });
    const [before] = await readCategories();

    assert.equal(before!.vendorAssignments.length, 2);

    for (const [body, name] of [
      [{ name: " Stage lighting ", enabled: true }, "Stage lighting"],
      [{ name: "Stage lighting", enabled: false }, "Stage lighting"],
      [{ name: "Lights", enabled: true }, "Lights"],
    ] as const) {
      const response = await send("put", `/service-categories/${id}`, accessToken, body);

      assert.equal(response.status, 200);
      assert.deepEqual(Object.keys(response.body), ["serviceCategory"]);

      const { updatedAt, ...rest } = response.body.serviceCategory;

      assert.deepEqual(rest, { id, name, enabled: body.enabled, createdAt: before!.createdAt.toISOString() });
      assert.deepEqual(await readCategories(), [
        { ...before!, name, enabled: body.enabled, updatedAt: new Date(updatedAt) },
      ]);
    }
  });

  it("keeps the stored value of a field that is left out", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id } = await prisma.serviceCategory.create({ data: { name: "Lighting" } });

    for (const [body, name, enabled] of [
      [{ enabled: false }, "Lighting", false],
      [{ name: " Lights " }, "Lights", false],
      [{ enabled: true }, "Lights", true],
      [{ name: "Lamps" }, "Lamps", true],
    ] as const) {
      const response = await send("put", `/service-categories/${id}`, accessToken, body);

      assert.equal(response.status, 200);
      assert.equal(response.body.serviceCategory.name, name);
      assert.equal(response.body.serviceCategory.enabled, enabled);

      const [stored] = await readCategories();

      assert.equal(stored!.name, name);
      assert.equal(stored!.enabled, enabled);
    }
  });

  it("changes only the capitals of its own name", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id } = await prisma.serviceCategory.create({ data: { name: "Lighting" } });
    const response = await send("put", `/service-categories/${id}`, accessToken, { name: "LIGHTING", enabled: true });

    assert.equal(response.status, 200);
    assert.equal(response.body.serviceCategory.name, "LIGHTING");
  });

  it("rejects the name of another category, in any case, and changes nothing", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await prisma.serviceCategory.create({ data: { name: "Lighting", enabled: false } });
    const { id } = await prisma.serviceCategory.create({ data: { name: "Sound" } });
    const before = await readCategories();

    for (const body of [{ name: "Lighting", enabled: false }, { name: "lighting", enabled: false }, { name: "lighting" }]) {
      const response = await send("put", `/service-categories/${id}`, accessToken, body);

      assert.equal(response.status, 409, JSON.stringify(body));
      assert.deepEqual(response.body, conflictBody);
    }

    assert.deepEqual(await readCategories(), before);
  });

  it("needs a name or enabled, and refuses an invalid one", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id } = await prisma.serviceCategory.create({ data: { name: "Lighting" } });
    const before = await readCategories();

    for (const [body, error] of [
      [{}, "At least one of name or enabled must be provided."],
      [{ Name: "Sound" }, "At least one of name or enabled must be provided."],
      ...invalidNames
        .filter(([name]) => name !== undefined)
        .flatMap(([name, message]) => [[{ name }, message] as const, [{ name, enabled: true }, message] as const]),
      [{ enabled: null }, "enabled must be a boolean."],
      [{ name: "Sound", enabled: "false" }, "enabled must be a boolean."],
      [{ name: "Sound", enabled: null }, "enabled must be a boolean."],
    ] as const) {
      const response = await send("put", `/service-categories/${id}`, accessToken, body);

      assert.equal(response.status, 400, error);
      assert.deepEqual(response.body, { error });
    }

    assert.deepEqual(await readCategories(), before);
  });

  it("refuses an unknown or malformed id", async () => {
    const accessToken = await authenticateAs("ADMIN");

    for (const body of [{ name: "Lighting", enabled: true }, { name: "Lighting" }, { enabled: true }]) {
      const unknown = await send("put", "/service-categories/unknown", accessToken, body);

      assert.equal(unknown.status, 404);
      assert.deepEqual(unknown.body, { error: "Service category not found." });
    }

    const malformed = await send("put", "/service-categories/a%00b", accessToken, { enabled: true });

    assert.equal(malformed.status, 400);
    assert.deepEqual(malformed.body, { error: "serviceCategoryId must not contain control characters." });
  });
});

describe("the other field changed while the request runs", () => {
  for (const [title, otherChange, body] of [
    ["a rename keeps the new state", { enabled: false }, { name: "Lights" }],
    ["a new state keeps the new name", { name: "Lights" }, { enabled: false }],
  ] as const) {
    it(title, async () => {
      const accessToken = await authenticateAs("ADMIN");
      const { id } = await prisma.serviceCategory.create({ data: { name: "Lighting" } });
      let pendingRequest: ReturnType<typeof startRequest> | undefined;
      const startRequest = async () => send("put", `/service-categories/${id}`, accessToken, body);

      // Commits once the request is waiting for the row.
      await prisma.$transaction(async (transactionClient) => {
        await transactionClient.serviceCategory.update({ where: { id }, data: otherChange });
        pendingRequest = startRequest();
        await waitForBlockedStatement('UPDATE "public"."ServiceCategory"');
      });

      const response = await pendingRequest!;

      assert.equal(response.status, 200);
      assert.equal(response.body.serviceCategory.name, "Lights");
      assert.equal(response.body.serviceCategory.enabled, false);
      const [stored] = await readCategories();
      assert.equal(stored!.name, "Lights");
      assert.equal(stored!.enabled, false);
    });
  }
});

describe("a name taken while the request runs", () => {
  // Takes the name in an open transaction, which commits once the request is waiting for it.
  const whileNameIsBeingTaken = async <T>(name: string, statementStart: string, startRequest: () => Promise<T>) => {
    let pendingRequest: Promise<T> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.serviceCategory.create({ data: { name } });
      pendingRequest = startRequest();
      await waitForBlockedStatement(statementStart);
    });

    return pendingRequest!;
  };

  it("is refused for a new category", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const response = await whileNameIsBeingTaken("Lighting", 'INSERT INTO "public"."ServiceCategory"', async () =>
      send("post", "/service-categories", accessToken, { name: "Lighting" }),
    );

    assert.equal(response.status, 409);
    assert.deepEqual(response.body, conflictBody);
    assert.equal(await prisma.serviceCategory.count(), 1);
  });

  it("is refused for a renamed category", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id } = await prisma.serviceCategory.create({ data: { name: "Sound" } });
    const response = await whileNameIsBeingTaken("Lighting", 'UPDATE "public"."ServiceCategory"', async () =>
      send("put", `/service-categories/${id}`, accessToken, { name: "lighting", enabled: true }),
    );

    assert.equal(response.status, 409);
    assert.deepEqual(response.body, conflictBody);
    assert.equal((await prisma.serviceCategory.findUniqueOrThrow({ where: { id } })).name, "Sound");
  });
});
