import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { prisma } from "../src/lib/prisma.js";
import { lockUserAdministration } from "../src/user/user-admin-lock.js";
import {
  api,
  authenticateAs,
  createTestUser,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

const send = (
  method: "get" | "head" | "post" | "put" | "patch" | "delete",
  url: string,
  accessToken: string,
  body?: object,
) => api[method](url).set("Authorization", `Bearer ${accessToken}`).send(body);

const readCategories = () =>
  prisma.serviceCategory.findMany({ orderBy: { id: "asc" }, include: { vendorAssignments: { orderBy: { id: "asc" } } } });

type CategoryResponse = {
  id: string;
  name: string;
  enabled: boolean;
  grades: Array<{ id: string; enabled: boolean; serviceGrade: { id: string; name: string } }>;
};

// Grades and categories get their names in small letters as their ids, and links get "<category>-<grade>".
const createGrades = (...names: string[]) =>
  prisma.serviceGrade.createMany({ data: names.map((name) => ({ id: name.toLowerCase(), name })) });

let createdCategoryCount = 0;

// Each category is newer than the one before it, and each grade in it too.
const createCategory = async (name: string, grades: string[] = []) => {
  const id = name.toLowerCase();
  const time = Date.parse("2026-04-10T10:00:00.000Z");
  createdCategoryCount += 1;

  await prisma.serviceCategory.create({ data: { id, name, createdAt: new Date(time + createdCategoryCount * 1000) } });
  await prisma.serviceCategoryGrade.createMany({
    data: grades.map((grade, index) => ({
      id: `${id}-${grade.toLowerCase()}`,
      serviceCategoryId: id,
      serviceGradeId: grade.toLowerCase(),
      createdAt: new Date(time + index),
    })),
  });
};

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
      ["patch", "/service-categories", { update: [{ id, name: "Sound" }] }],
      ["patch", "/service-categories", {}],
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

  const authenticateVendor = async () => {
    const accessToken = await authenticateAs();
    const { user } = (await send("get", "/auth/me", accessToken)).body;
    await prisma.vendorAssignment.create({
      data: { user: { connect: { id: user.id } }, serviceCategory: { create: { name: "Flowers" } } },
    });

    return accessToken;
  };

  for (const [caller, authenticate, canRead] of [
    ["a Manager", () => authenticateAs("MANAGER"), true],
    ["a Viewer", () => authenticateAs("VIEWER"), true],
    ["a Vendor", authenticateVendor, false],
    ["a user without a role", () => authenticateAs(), false],
  ] as const) {
    it(`${canRead ? "only lets" : "is denied to"} ${caller}${canRead ? " read" : ""}`, async () => {
      const accessToken = await authenticate();
      const { id } = await prisma.serviceCategory.create({ data: { name: "Lighting" } });
      const before = await readCategories();

      for (const [method, url, body] of requests(id)) {
        const response = await send(method, url, accessToken, body);

        if (canRead && (method === "get" || method === "head")) {
          assert.equal(response.status, url.endsWith("invalid") ? 400 : 200, `${method} ${url}`);
          continue;
        }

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
      "grades",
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

describe("the grades of a listed category", () => {
  it("are there, oldest link first, whether they are enabled or not", async () => {
    const accessToken = await authenticateAs("VIEWER");
    await createGrades("A", "B", "C");
    await createCategory("Lighting", ["C", "A"]);
    await createCategory("Sound");
    await prisma.serviceCategoryGrade.update({ where: { id: "lighting-a" }, data: { enabled: false } });

    const { serviceCategories } = (await send("get", "/service-categories", accessToken)).body;

    assert.deepEqual(
      serviceCategories.map(({ id, grades }: CategoryResponse) => [id, grades]),
      [
        ["sound", []],
        [
          "lighting",
          [
            { id: "lighting-c", enabled: true, serviceGrade: { id: "c", name: "C" } },
            { id: "lighting-a", enabled: false, serviceGrade: { id: "a", name: "A" } },
          ],
        ],
      ],
    );
  });
});

describe("POST /service-categories", () => {
  it("creates an enabled category with a trimmed name", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const response = await send("post", "/service-categories", accessToken, { name: "  Lighting  " });

    assert.equal(response.status, 201);
    assert.deepEqual(Object.keys(response.body), ["serviceCategory"]);

    const { id, createdAt, updatedAt, ...rest } = response.body.serviceCategory;

    assert.deepEqual(rest, { name: "Lighting", enabled: true, grades: [] });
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
      data: {
        name: "Lighting",
        vendorAssignments: { create: vendors.map((vendor) => ({ userId: vendor.id })) },
        grades: { create: { id: "link", enabled: false, serviceGrade: { create: { id: "a", name: "A" } } } },
      },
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

      assert.deepEqual(rest, {
        id,
        name,
        enabled: body.enabled,
        createdAt: before!.createdAt.toISOString(),
        grades: [{ id: "link", enabled: false, serviceGrade: { id: "a", name: "A" } }],
      });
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

const createPackage = (
  serviceCategoryId: string,
  serviceGradeId: string,
  client: Pick<typeof prisma, "servicePackage"> = prisma,
) =>
  client.servicePackage.create({
    data: {
      name: `Package ${serviceGradeId}`,
      serviceCategoryId,
      serviceGradeId,
      vendorPrice: "100",
      customerPrice: "150",
    },
  });

describe("PATCH /service-categories", () => {
  const save = async (accessToken: string, body?: unknown) =>
    send("patch", "/service-categories", accessToken, body as object);

  // Such as "Lighting: A, B (off)".
  const summarize = (categories: CategoryResponse[]) =>
    categories.map(({ name, enabled, grades }) => {
      const gradeNames = grades.map((grade) => `${grade.serviceGrade.name}${grade.enabled ? "" : " (off)"}`);

      return `${name}${enabled ? "" : " (off)"}: ${gradeNames.join(", ")}`;
    });

  const assertSaved = (response: Awaited<ReturnType<typeof save>>, expected: string[]) => {
    assert.equal(response.status, 200, response.text);
    assert.deepEqual(Object.keys(response.body), ["serviceCategories"]);
    assert.deepEqual(summarize(response.body.serviceCategories), expected);
  };

  const assertRefused = (response: Awaited<ReturnType<typeof save>>, status: number, error: string) => {
    assert.equal(response.status, status, `${error} ${response.text}`);
    assert.deepEqual(response.body, { error });
  };

  const readAll = async () => ({
    categories: await readCategories(),
    links: await prisma.serviceCategoryGrade.findMany({ orderBy: { id: "asc" } }),
    grades: await prisma.serviceGrade.findMany({ orderBy: { id: "asc" } }),
    packages: await prisma.servicePackage.findMany({ orderBy: { id: "asc" } }),
  });

  const gradeTakenError = "This service grade is already in this service category.";
  const packageError = (grade: string, category: string) =>
    `A service package uses ${grade} in ${category}. Disable that grade and add another.`;

  // Adds a category with grades, renames another, adds a grade, changes a grade and moves a switch.
  const allChanges = {
    add: [{ name: " Stage ", grades: [{ serviceGradeId: "b" }, { serviceGradeId: "a", enabled: false }] }],
    update: [
      { id: "lighting", name: " Lights " },
      { id: "sound", addGrades: [{ serviceGradeId: "c" }] },
      { id: "flowers", updateGrades: [{ id: "flowers-a", serviceGradeId: "c" }, { id: "flowers-b", enabled: false }] },
    ],
  };

  const createAll = async () => {
    await createGrades("A", "B", "C");
    await createCategory("Lighting", ["A", "B"]);
    await createCategory("Sound", ["B"]);
    await createCategory("Flowers", ["A", "B"]);
  };

  it("saves every kind of change together, and lists all categories, newest first", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createAll();
    const vendor = await createTestUser();
    await prisma.vendorAssignment.create({ data: { userId: vendor.id, serviceCategoryId: "lighting" } });
    const before = await readAll();

    const response = await save(accessToken, allChanges);

    assertSaved(response, ["Stage: B, A (off)", "Flowers: C, B (off)", "Sound: B, C", "Lights: A, B"]);
    assert.deepEqual(Object.keys(response.body.serviceCategories[0]).sort(), [
      "createdAt",
      "enabled",
      "grades",
      "id",
      "name",
      "updatedAt",
    ]);
    assert.deepEqual(Object.keys(response.body.serviceCategories[0].grades[0]).sort(), ["enabled", "id", "serviceGrade"]);

    const listed = await send("get", "/service-categories", accessToken);
    assert.deepEqual(listed.body.serviceCategories, response.body.serviceCategories);

    const stored = await readAll();
    assert.deepEqual(stored.grades, before.grades);

    for (const { id, createdAt, vendorAssignments } of before.categories) {
      const kept = stored.categories.find((category) => category.id === id);

      assert.deepEqual([kept?.createdAt, kept?.vendorAssignments], [createdAt, vendorAssignments], id);
    }

    for (const { id, serviceCategoryId, createdAt } of before.links) {
      const kept = stored.links.find((link) => link.id === id);

      assert.deepEqual([kept?.serviceCategoryId, kept?.createdAt], [serviceCategoryId, createdAt], id);
    }
  });

  it("saves nothing when one item is wrong", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createAll();
    const before = await readAll();
    const { add, update } = allChanges;

    for (const [body, status, error] of [
      [{ add, update: [...update, { id: "unknown", enabled: false }] }, 404, "Service category not found."],
      [{ add: [...add, { name: "flowers" }], update }, 409, conflictBody.error],
      [
        { add: [...add, { name: "Tent", grades: [{ serviceGradeId: "unknown" }] }], update },
        404,
        "Service grade not found.",
      ],
    ] as const) {
      assertRefused(await save(accessToken, body), status, error);
      assert.deepEqual(await readAll(), before, error);
    }
  });

  it("changes a grade that two categories share only in the category it is sent for", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createGrades("A", "B");
    await createCategory("Lighting", ["A"]);
    await createCategory("Sound", ["A"]);

    for (const [change, expected] of [
      [{ enabled: false }, "Lighting: A (off)"],
      [{ serviceGradeId: "b" }, "Lighting: B (off)"],
      [{ serviceGradeId: "a", enabled: true }, "Lighting: A"],
    ] as const) {
      const updateGrades = [{ id: "lighting-a", ...change }];

      assertSaved(await save(accessToken, { update: [{ id: "lighting", updateGrades }] }), ["Sound: A", expected]);
    }
  });

  it("keeps the field that an update leaves out", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createGrades("A", "B");
    await createCategory("Lighting", ["A"]);

    for (const [change, expected] of [
      [{ enabled: false }, "Lighting (off): A"],
      [{ name: "Lights" }, "Lights (off): A"],
      [{ addGrades: [{ serviceGradeId: "b", enabled: false }] }, "Lights (off): A, B (off)"],
      [{ enabled: true, addGrades: [], updateGrades: [] }, "Lights: A, B (off)"],
      [{ name: "LIGHTS" }, "LIGHTS: A, B (off)"],
    ] as const) {
      assertSaved(await save(accessToken, { add: [], update: [{ id: "lighting", ...change }] }), [expected]);
    }
  });

  it("makes the first category in the list the newest, and keeps the order of the grades", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const names = Array.from({ length: 30 }, (_, index) => `Item ${(index * 7) % 30}`);
    await prisma.serviceGrade.createMany({ data: names.map((name) => ({ id: name, name })) });
    const toGrades = (added: string[]) => added.map((serviceGradeId) => ({ serviceGradeId }));

    await save(accessToken, { add: [{ name: "Oldest", grades: toGrades(names.slice(0, 20)) }] });
    const { serviceCategories } = (await save(accessToken, { add: names.map((name) => ({ name })) })).body;
    const { id } = serviceCategories.at(-1);
    await save(accessToken, { update: [{ id, addGrades: toGrades(names.slice(20, 29)) }] });
    const response = await save(accessToken, {
      add: [{ name: "Newest", enabled: false }],
      update: [{ id, addGrades: toGrades(names.slice(29)) }],
    });

    assertSaved(response, ["Newest (off): ", ...names.map((name) => `${name}: `), `Oldest: ${names.join(", ")}`]);
  });

  it("lets categories swap names, and a new category take over an old name", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createCategory("Lighting");
    await createCategory("Sound");

    assertSaved(
      await save(accessToken, {
        update: [
          { id: "lighting", name: "Sound" },
          { id: "sound", name: "Lighting" },
        ],
      }),
      ["Lighting: ", "Sound: "],
    );
    assertSaved(
      await save(accessToken, { add: [{ name: "lighting" }], update: [{ id: "sound", name: "Audio" }] }),
      ["lighting: ", "Audio: ", "Sound: "],
    );
  });

  it("lets two grades of a category swap places, and keeps their ids", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createGrades("A", "B", "C");
    await createCategory("Lighting", ["A", "B"]);

    const swapped = await save(accessToken, {
      update: [
        {
          id: "lighting",
          updateGrades: [
            { id: "lighting-a", serviceGradeId: "b" },
            { id: "lighting-b", serviceGradeId: "a", enabled: false },
          ],
        },
      ],
    });

    assertSaved(swapped, ["Lighting: B, A (off)"]);
    assert.deepEqual(
      swapped.body.serviceCategories[0].grades.map(({ id }: { id: string }) => id),
      ["lighting-a", "lighting-b"],
    );

    // A grade that is changed away can be added again in the same save.
    assertSaved(
      await save(accessToken, {
        update: [
          {
            id: "lighting",
            addGrades: [{ serviceGradeId: "b" }],
            updateGrades: [{ id: "lighting-a", serviceGradeId: "c" }],
          },
        ],
      }),
      ["Lighting: C, A (off), B"],
    );
  });

  it("refuses names and grades that are taken, in the request or after it", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createGrades("A", "B", "C");
    await createCategory("Lighting", ["A", "B"]);
    await createCategory("Sound");
    const before = await readAll();
    const gradeA = { serviceGradeId: "a" };
    const gradeC = { serviceGradeId: "c" };

    for (const [body, error] of [
      [{ add: [{ name: "LIGHTING" }] }, conflictBody.error],
      [{ add: [{ name: "Stage" }, { name: "stage" }] }, conflictBody.error],
      [{ update: [{ id: "sound", name: "lighting" }] }, conflictBody.error],
      [{ add: [{ name: "Stage" }], update: [{ id: "sound", name: "Stage" }] }, conflictBody.error],
      [{ add: [{ name: "Stage", grades: [gradeA, gradeA] }] }, gradeTakenError],
      [{ update: [{ id: "lighting", addGrades: [gradeA] }] }, gradeTakenError],
      [{ update: [{ id: "lighting", addGrades: [gradeC, { ...gradeC, enabled: false }] }] }, gradeTakenError],
      [{ update: [{ id: "lighting", updateGrades: [{ id: "lighting-b", ...gradeA }] }] }, gradeTakenError],
      [
        { update: [{ id: "lighting", addGrades: [gradeC], updateGrades: [{ id: "lighting-b", ...gradeC }] }] },
        gradeTakenError,
      ],
    ] as const) {
      assertRefused(await save(accessToken, body), 409, error);
      assert.deepEqual(await readAll(), before, JSON.stringify(body));
    }
  });

  it("refuses to change a grade that a package uses, naming the first one in the request as it is saved", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createGrades("A", "B", "C");
    await createCategory("Lighting", ["A", "B"]);
    await createCategory("Sound", ["A", "B"]);
    await createPackage("lighting", "a");
    await createPackage("sound", "a");
    await createPackage("sound", "b");
    const before = await readAll();
    const toC = (id: string) => ({ id, serviceGradeId: "c" });

    for (const [update, grade, category] of [
      [[{ id: "lighting", updateGrades: [toC("lighting-a")] }], "A", "Lighting"],
      [[{ id: "lighting", updateGrades: [{ ...toC("lighting-a"), enabled: false }] }], "A", "Lighting"],
      [[{ id: "lighting", name: "Lights", updateGrades: [toC("lighting-a")] }], "A", "Lighting"],
      // The grade itself stays in the category, but on another link.
      [
        [{ id: "lighting", addGrades: [{ serviceGradeId: "a" }], updateGrades: [toC("lighting-a")] }],
        "A",
        "Lighting",
      ],
      [
        [
          {
            id: "lighting",
            updateGrades: [
              { id: "lighting-b", serviceGradeId: "a" },
              { id: "lighting-a", serviceGradeId: "b" },
            ],
          },
        ],
        "A",
        "Lighting",
      ],
      [
        [
          { id: "sound", enabled: false, updateGrades: [toC("sound-b"), { id: "sound-a", enabled: false }] },
          { id: "lighting", updateGrades: [toC("lighting-a")] },
        ],
        "B",
        "Sound",
      ],
      [
        [
          { id: "lighting", updateGrades: [toC("lighting-b")] },
          {
            id: "sound",
            updateGrades: [
              { id: "sound-b", serviceGradeId: "a" },
              { id: "sound-a", serviceGradeId: "b" },
            ],
          },
        ],
        "B",
        "Sound",
      ],
    ] as const) {
      assertRefused(await save(accessToken, { add: [{ name: "Stage" }], update }), 409, packageError(grade, category));
      assert.deepEqual(await readAll(), before, JSON.stringify(update));
    }
  });

  it("disables a grade that a package uses, and leaves the package as it was", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createGrades("A", "B", "C");
    await createCategory("Lighting", ["A", "B"]);
    await createCategory("Sound", ["A"]);
    await createPackage("lighting", "a");
    const { packages } = await readAll();

    // Sending the saved grade changes nothing, and a grade is free where no package uses it.
    assertSaved(
      await save(accessToken, {
        update: [
          {
            id: "lighting",
            addGrades: [{ serviceGradeId: "c" }],
            updateGrades: [
              { id: "lighting-a", serviceGradeId: "a", enabled: false },
              { id: "lighting-b", enabled: false },
            ],
          },
          { id: "sound", updateGrades: [{ id: "sound-a", serviceGradeId: "b" }] },
        ],
      }),
      ["Sound: B", "Lighting: A (off), B (off), C"],
    );
    assert.deepEqual((await readAll()).packages, packages);
  });

  it("refuses unknown categories, links and grades, and a link of another category", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createGrades("A", "B");
    await createCategory("Lighting", ["A"]);
    await createCategory("Sound", ["A"]);
    const before = await readAll();
    const gradeError = "Service grade not found.";

    for (const [body, error] of [
      [{ update: [{ id: "unknown", name: "Stage" }] }, "Service category not found."],
      [{ update: [{ id: "unknown", addGrades: [{ serviceGradeId: "a" }] }] }, "Service category not found."],
      [{ add: [{ name: "Stage", grades: [{ serviceGradeId: "unknown" }] }] }, gradeError],
      [{ update: [{ id: "sound", addGrades: [{ serviceGradeId: "unknown" }] }] }, gradeError],
      [{ update: [{ id: "sound", updateGrades: [{ id: "sound-a", serviceGradeId: "unknown" }] }] }, gradeError],
      [{ update: [{ id: "sound", updateGrades: [{ id: "unknown", enabled: false }] }] }, gradeError],
      [{ update: [{ id: "sound", updateGrades: [{ id: "lighting-a", enabled: false }] }] }, gradeError],
      [
        {
          update: [
            { id: "lighting", enabled: false },
            { id: "sound", updateGrades: [{ id: "lighting-a", serviceGradeId: "b" }] },
          ],
        },
        gradeError,
      ],
    ] as const) {
      assertRefused(await save(accessToken, body), 404, error);
      assert.deepEqual(await readAll(), before, JSON.stringify(body));
    }
  });

  it("refuses an invalid request", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createGrades("A");
    await createCategory("Lighting", ["A"]);
    const before = await readAll();
    const noChange = "At least one change must be provided.";
    const tooMany = "At most 100 changes can be saved at once.";
    const noCategoryChange = "At least one of name, enabled, addGrades or updateGrades must be provided.";
    const noGradeChange = "At least one of serviceGradeId or enabled must be provided.";
    const gradeA = { serviceGradeId: "a" };
    const repeat = <T>(item: T) => Array.from({ length: 101 }, () => item);
    const add = (category: object) => ({ add: [{ name: "Stage", ...category }] });
    const update = (category: object) => ({ update: [{ id: "lighting", ...category }] });

    for (const [body, error] of [
      [undefined, "body must be an object."],
      [[], "body must be an object."],
      [{}, noChange],
      [{ add: [], update: [] }, noChange],
      [{ add: {} }, "add must be an array."],
      [{ update: null }, "update must be an array."],
      [{ add: ["Stage"] }, "add[0] must be an object."],
      [{ update: [null] }, "update[0] must be an object."],
      [{ add: repeat({ name: "Stage" }) }, tooMany],
      [{ update: repeat({ id: "lighting", enabled: false }) }, tooMany],
      ...invalidNames.map(([name, message]) => [add({ name }), message] as const),
      ...invalidNames.slice(1).map(([name, message]) => [update({ name }), message] as const),
      [add({ enabled: "true" }), "enabled must be a boolean."],
      [add({ grades: gradeA }), "add[0].grades must be an array."],
      [add({ grades: ["a"] }), "add[0].grades[0] must be an object."],
      [add({ grades: repeat(gradeA) }), tooMany],
      [add({ grades: [{}] }), "serviceGradeId must be a string."],
      [add({ grades: [{ ...gradeA, enabled: 1 }] }), "enabled must be a boolean."],
      [{ update: [{ name: "Stage" }] }, "serviceCategoryId must be a string."],
      [{ update: [{ id: "a\0b", name: "Stage" }] }, "serviceCategoryId must not contain control characters."],
      [update({}), noCategoryChange],
      [update({ addGrades: [], updateGrades: [] }), noCategoryChange],
      [update({ enabled: null }), "enabled must be a boolean."],
      [update({ addGrades: {} }), "update[0].addGrades must be an array."],
      [update({ addGrades: repeat(gradeA) }), tooMany],
      [update({ addGrades: [{ serviceGradeId: "a\0b" }] }), "serviceGradeId must not contain control characters."],
      [update({ updateGrades: "a" }), "update[0].updateGrades must be an array."],
      [update({ updateGrades: [7] }), "update[0].updateGrades[0] must be an object."],
      [update({ updateGrades: repeat({ id: "lighting-a", enabled: false }) }), tooMany],
      [update({ updateGrades: [{ enabled: false }] }), "serviceCategoryGradeId must be a string."],
      [update({ updateGrades: [{ id: "lighting-a" }] }), noGradeChange],
      [update({ updateGrades: [{ id: "lighting-a", serviceGradeId: null }] }), "serviceGradeId must be a string."],
      [update({ updateGrades: [{ id: "lighting-a", enabled: "no" }] }), "enabled must be a boolean."],
      [
        update({ updateGrades: [{ id: "lighting-a", enabled: false }, { id: "lighting-a", ...gradeA }] }),
        "Each service grade can be changed only once.",
      ],
      [
        { update: [{ id: "lighting", name: "Lights" }, { id: "lighting", enabled: false }] },
        "Each service category can be changed only once.",
      ],
    ] as const) {
      assertRefused(await save(accessToken, body), 400, error);
    }

    assert.deepEqual(await readAll(), before);
  });

  it("accepts 100 changes in each list", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const ids = Array.from({ length: 100 }, (_, index) => `Item ${index}`);
    await prisma.serviceGrade.createMany({ data: ids.map((id) => ({ id, name: id })) });
    await prisma.serviceCategory.createMany({ data: ids.map((id) => ({ id, name: id })) });

    const response = await save(accessToken, {
      add: ids.map((id, index) => ({
        name: `New ${id}`,
        ...(index === 0 ? { grades: ids.map((serviceGradeId) => ({ serviceGradeId })) } : {}),
      })),
      update: ids.map((id) => ({ id, name: `Changed ${id}` })),
    });

    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.serviceCategories.length, 200);
    assert.equal(response.body.serviceCategories[0].grades.length, 100);
  });

  describe("at the same time as another", () => {
    // Holds the lock of all saves until both requests wait for it, so that neither finishes before the other starts.
    const saveTogether = async (accessToken: string, bodies: [object, object]) => {
      let responses: Promise<Array<Awaited<ReturnType<typeof save>>>> | undefined;

      await prisma.$transaction(async (transactionClient) => {
        await lockUserAdministration(transactionClient);
        responses = Promise.all(bodies.map((body) => save(accessToken, body)));
        await waitForBlockedStatement("SELECT pg_advisory_xact_lock", 2);
      });

      return (await responses!).sort((first, second) => first.status - second.status);
    };

    it("saves both when they change different categories", async () => {
      const accessToken = await authenticateAs("ADMIN");
      await createGrades("A");
      await createCategory("Lighting");
      await createCategory("Sound", ["A"]);

      const responses = await saveTogether(accessToken, [
        { update: [{ id: "lighting", name: "Lights", addGrades: [{ serviceGradeId: "a" }] }] },
        { update: [{ id: "sound", updateGrades: [{ id: "sound-a", enabled: false }] }] },
      ]);

      assert.deepEqual(
        responses.map(({ status }) => status),
        [200, 200],
      );

      const listed = await send("get", "/service-categories", accessToken);
      assert.deepEqual(summarize(listed.body.serviceCategories), ["Sound: A (off)", "Lights: A"]);
    });

    it("saves one when both add the same grade to a category", async () => {
      const accessToken = await authenticateAs("ADMIN");
      await createGrades("A");
      await createCategory("Lighting");
      const body = { update: [{ id: "lighting", addGrades: [{ serviceGradeId: "a" }] }] };

      const [saved, refused] = await saveTogether(accessToken, [body, body]);

      assertSaved(saved!, ["Lighting: A"]);
      assertRefused(refused!, 409, gradeTakenError);
      assert.equal(await prisma.serviceCategoryGrade.count(), 1);
    });

    // POST /service-categories takes no lock.
    it("refuses a name that a new category takes meanwhile", async () => {
      const accessToken = await authenticateAs("ADMIN");
      await createCategory("Sound");
      const before = await readAll();

      for (const [body, blockedStatement] of [
        [{ add: [{ name: "Lighting" }] }, 'INSERT INTO "public"."ServiceCategory"'],
        [{ update: [{ id: "sound", name: "Lighting" }] }, 'UPDATE "public"."ServiceCategory"'],
      ] as const) {
        let pendingSave: ReturnType<typeof save> | undefined;

        await prisma.$transaction(async (transactionClient) => {
          await transactionClient.serviceCategory.create({ data: { id: "other", name: "Lighting" } });
          pendingSave = save(accessToken, body);
          await waitForBlockedStatement(blockedStatement);
        });

        assertRefused(await pendingSave!, 409, conflictBody.error);
        await prisma.serviceCategory.delete({ where: { id: "other" } });
        assert.deepEqual(await readAll(), before);
      }
    });

    describe("a package that is being added", () => {
      // Adds a package for grade A of Lighting in an open transaction, which ends once the request is waiting for it.
      const saveWhileAdding = async (accessToken: string, body: object, isAdded: boolean) => {
        let pendingSave: ReturnType<typeof save> | undefined;
        const notAdded = new Error("The package isn't added after all.");

        await prisma
          .$transaction(async (transactionClient) => {
            await createPackage("lighting", "a", transactionClient);
            pendingSave = save(accessToken, body);
            await waitForBlockedStatement('SELECT "id" FROM "ServiceCategoryGrade"');

            if (!isAdded) {
              throw notAdded;
            }
          })
          .catch((error: unknown) => {
            if (error !== notAdded) {
              throw error;
            }
          });

        return pendingSave!;
      };

      const update = [
        {
          id: "lighting",
          name: "Lights",
          updateGrades: [
            { id: "lighting-b", serviceGradeId: "c" },
            { id: "lighting-a", serviceGradeId: "b" },
          ],
        },
      ];

      const createLighting = async () => {
        await createGrades("A", "B", "C");
        await createCategory("Lighting", ["A", "B"]);
      };

      it("keeps its grade", async () => {
        const accessToken = await authenticateAs("ADMIN");
        await createLighting();
        const before = await readAll();

        assertRefused(await saveWhileAdding(accessToken, { update }, true), 409, packageError("A", "Lighting"));

        const { packages, ...rest } = await readAll();
        assert.deepEqual({ ...rest, packages: [] }, before);
        assert.equal(packages.length, 1);
      });

      it("doesn't count when it isn't added after all", async () => {
        const accessToken = await authenticateAs("ADMIN");
        await createLighting();

        assertSaved(await saveWhileAdding(accessToken, { update }, false), ["Lights: B, C"]);
        assert.equal(await prisma.servicePackage.count(), 0);
      });
    });

    it("waits for a transaction that locks the same categories in the order of their ids", async () => {
      const accessToken = await authenticateAs("ADMIN");
      // Neither the order of creation nor the order of the request is the order of the ids.
      await createCategory("B");
      await createCategory("A");
      let pendingSave: ReturnType<typeof save> | undefined;

      await prisma.$transaction(async (transactionClient) => {
        await transactionClient.$queryRaw`SELECT 1 FROM "ServiceCategory" WHERE "id" = 'a' FOR SHARE`;
        pendingSave = save(accessToken, {
          update: [
            { id: "b", name: "Renamed" },
            { id: "a", enabled: false },
          ],
        });
        await waitForBlockedStatement('SELECT "id" FROM "ServiceCategory"');
        await transactionClient.$queryRaw`SELECT 1 FROM "ServiceCategory" WHERE "id" = 'b' FOR SHARE`;
      });

      assertSaved(await pendingSave!, ["A (off): ", "Renamed: "]);
    });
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
