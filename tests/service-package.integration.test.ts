import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import type { Prisma } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import {
  resetStoredFileStorageForTesting,
  setStoredFileStorageForTesting,
} from "../src/stored-file/stored-file.service.js";
import {
  api,
  authenticateAs,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";
import { MemoryStorage } from "./memory-storage.js";

let storage: MemoryStorage;

setupIntegrationTestLifecycle();

beforeEach(() => {
  storage = new MemoryStorage();
  setStoredFileStorageForTesting(storage);
});

afterEach(resetStoredFileStorageForTesting);

type PackageResponse = {
  id: string;
  name: string;
  enabled: boolean;
  files: Array<{ id: string; gcsPath: string }>;
  updatedAt: string;
};

const send = (method: "get" | "post" | "put" | "patch" | "delete", url: string, accessToken: string, body?: unknown) =>
  api[method](url)
    .set("Authorization", `Bearer ${accessToken}`)
    .send(body as object);

const maxSize = 10 * 1024 * 1024;

const packageFile = (name: string, extension = "pdf") => ({
  gcsPath: `documents/service-packages/${name}.${extension}`,
  originalName: `${name}.${extension}`,
  sizeInBytes: 2048,
});

const packageFiles = (count: number, prefix = "file") =>
  Array.from({ length: count }, (_, index) => packageFile(`${prefix}-${index}`));

const gold = {
  name: "Gold",
  serviceCategoryId: "lighting",
  serviceGradeId: "a",
  vendorPrice: "100000.5",
  customerPrice: "120000",
  comments: null as string | null,
};

const silver = { ...gold, name: "Silver", serviceGradeId: "b" };

// Lighting has the grades A and B, and Sound has only A. No category has C. A link's id is "<category>-<grade>".
const createCatalogue = async () => {
  await prisma.serviceGrade.createMany({ data: ["A", "B", "C"].map((name) => ({ id: name.toLowerCase(), name })) });

  for (const [name, grades] of [
    ["Lighting", ["a", "b"]],
    ["Sound", ["a"]],
  ] as const) {
    const id = name.toLowerCase();
    const links = grades.map((serviceGradeId) => ({ id: `${id}-${serviceGradeId}`, serviceGradeId }));

    await prisma.serviceCategory.create({ data: { id, name, grades: { createMany: { data: links } } } });
  }
};

const setUp = async () => {
  await createCatalogue();

  return authenticateAs("MANAGER");
};

const disableCategory = (id: string, client: Prisma.TransactionClient = prisma) =>
  client.serviceCategory.update({ where: { id }, data: { enabled: false } });

const disableLink = (id: string, client: Prisma.TransactionClient = prisma) =>
  client.serviceCategoryGrade.update({ where: { id }, data: { enabled: false } });

const createPackage = async (accessToken: string, body: object = gold): Promise<PackageResponse> => {
  const response = await send("post", "/service-packages", accessToken, body);
  assert.equal(response.status, 201, response.text);

  return response.body.servicePackage;
};

const savePackage = async (accessToken: string, id: string, body: object): Promise<PackageResponse> => {
  const response = await send("put", `/service-packages/${id}`, accessToken, body);
  assert.equal(response.status, 200, response.text);

  return response.body.servicePackage;
};

const readAll = async () => ({
  packages: await prisma.servicePackage.findMany({ orderBy: { id: "asc" } }),
  files: await prisma.file.findMany({ orderBy: { id: "asc" } }),
});

const getPaths = ({ files }: PackageResponse) => files.map(({ gcsPath }) => gcsPath);

const assertRefused = (response: { status: number; body: unknown }, status: number, error: string, label?: string) => {
  assert.deepEqual([response.status, response.body], [status, { error }], label);
};

const nameTaken = "A service package with this name already exists in this service category.";
const combinationTaken = "This service category and grade already have a service package.";
const categoryDisabled = "This service category is disabled. Choose another.";
const gradeDisabled = "This service grade is disabled. Choose another.";
const gradeNotInCategory = "This service grade isn't in this service category.";
const pathTaken = "A file with that gcsPath already exists.";
const tooManyFiles = "A service package can have at most 10 attachments.";

describe("access to the service packages API", () => {
  it("lets a Viewer read but not change packages, and refuses a Vendor and a caller without a token", async () => {
    const managerToken = await setUp();
    const { id } = await createPackage(managerToken, { ...gold, addFiles: [packageFile("photo")] });
    const before = await readAll();

    for (const [method, url, body] of [
      ["get", "/service-packages", undefined],
      ["post", "/service-packages", silver],
      ["put", `/service-packages/${id}`, { ...gold, name: "Changed" }],
      ["patch", `/service-packages/${id}`, { enabled: false }],
    ] as const) {
      const viewer = await send(method, url, await authenticateAs("VIEWER"), body);

      assert.equal(viewer.status, method === "get" ? 200 : 403, method);

      // Vendor isn't a stored role: someone with a category is one.
      const vendorToken = await authenticateAs();
      const { user } = (await send("get", "/auth/me", vendorToken)).body;
      await prisma.vendorAssignment.create({ data: { userId: user.id, serviceCategoryId: "lighting" } });

      assertRefused(await send(method, url, vendorToken, body), 403, "You are not authorized to perform this action.");
      assert.equal((await api[method](url).send(body)).status, 401, method);
    }

    assert.deepEqual(await readAll(), before);
  });

  it("has no way to delete a package", async () => {
    const accessToken = await setUp();
    const { id } = await createPackage(accessToken);

    for (const token of [accessToken, await authenticateAs("ADMIN")]) {
      assert.equal((await send("delete", `/service-packages/${id}`, token)).status, 404);
    }

    assert.equal(await prisma.servicePackage.count(), 1);
  });
});

describe("GET /service-packages", () => {
  it("lists all packages, newest first, with the switches of their category and grade", async () => {
    const accessToken = await setUp();
    assert.deepEqual((await send("get", "/service-packages", accessToken)).body, { servicePackages: [] });

    await disableCategory("sound");
    await disableLink("lighting-b");
    const time = Date.parse("2026-04-10T10:00:00.000Z");
    const prices = { vendorPrice: "0", customerPrice: "99999999.99" };
    await prisma.servicePackage.createMany({
      data: [
        { ...silver, ...prices, id: "middle", createdAt: new Date(time + 1) },
        { ...gold, ...prices, id: "newest", enabled: false, createdAt: new Date(time + 2) },
        { ...gold, ...prices, id: "oldest", serviceCategoryId: "sound", createdAt: new Date(time) },
      ],
    });

    const response = await send("get", "/service-packages?limit=1", accessToken);
    const servicePackages: Array<Record<string, unknown>> = response.body.servicePackages;

    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(response.body), ["servicePackages"]);
    assert.deepEqual(
      servicePackages.map(({ id, enabled, serviceCategory, serviceGrade }) => [
        id,
        enabled,
        serviceCategory,
        serviceGrade,
      ]),
      [
        [
          "newest",
          false,
          { id: "lighting", name: "Lighting", enabled: true },
          { id: "a", name: "A", enabled: true },
        ],
        [
          "middle",
          true,
          { id: "lighting", name: "Lighting", enabled: true },
          { id: "b", name: "B", enabled: false },
        ],
        ["oldest", true, { id: "sound", name: "Sound", enabled: false }, { id: "a", name: "A", enabled: true }],
      ],
    );
    assert.deepEqual([servicePackages[0]!.vendorPrice, servicePackages[0]!.customerPrice], ["0.00", "99999999.99"]);
  });

  it("answers while a package moves away from a grade that its category then loses", async () => {
    const accessToken = await setUp();
    const { id } = await createPackage(accessToken);
    let pendingList: ReturnType<typeof send> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.$executeRaw`LOCK TABLE "ServiceCategoryGrade" IN ACCESS EXCLUSIVE MODE`;
      const list = send("get", "/service-packages", accessToken);
      pendingList = list;
      void list.then(() => undefined, () => undefined);
      await waitForBlockedStatement("SELECT");
      await transactionClient.servicePackage.update({ where: { id }, data: { serviceGradeId: "b" } });
      await transactionClient.serviceCategoryGrade.delete({ where: { id: "lighting-a" } });
    });

    const response = await pendingList!;

    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.servicePackages[0].serviceGrade.id, "a");
  });
});

describe("POST /service-packages", () => {
  it("creates an enabled package with its files, oldest first", async () => {
    const accessToken = await setUp();
    const files = [
      packageFile("z-offer"),
      { ...packageFile("a_photo", "jpeg"), originalName: "Hall photo", sizeInBytes: maxSize },
      { ...packageFile("m-1", "docx"), sizeInBytes: 1 },
    ];
    const response = await send("post", "/service-packages", accessToken, {
      ...gold,
      name: "  Gold \u200b",
      comments: "  First line\r\n\tSecond line ",
      enabled: false,
      addFiles: files,
    });

    assert.equal(response.status, 201, response.text);
    assert.deepEqual(Object.keys(response.body), ["servicePackage"]);

    const { id, createdAt, updatedAt, files: savedFiles, ...rest } = response.body.servicePackage;

    assert.deepEqual(rest, {
      name: "Gold",
      enabled: true,
      vendorPrice: "100000.50",
      customerPrice: "120000.00",
      comments: "First line\r\n\tSecond line",
      serviceCategory: { id: "lighting", name: "Lighting", enabled: true },
      serviceGrade: { id: "a", name: "A", enabled: true },
    });
    assert.ok(!Number.isNaN(Date.parse(createdAt)) && !Number.isNaN(Date.parse(updatedAt)));
    assert.deepEqual(
      savedFiles.map(({ id: fileId, ...file }: { id: string }) => [typeof fileId, file]),
      files.map((file, index) => ["string", { ...file, extension: ["pdf", "jpeg", "docx"][index] }]),
    );

    const list = await send("get", "/service-packages", accessToken);
    assert.deepEqual(list.body.servicePackages, [response.body.servicePackage]);
    assert.equal(await prisma.file.count({ where: { servicePackageId: id, eventBookingId: null } }), 3);
  });

  it("accepts every allowed file type, 10 files, and a customer price below the vendor price", async () => {
    const accessToken = await setUp();
    const extensions = ["pdf", "jpg", "jpeg", "png", "doc", "docx"];
    const addFiles = [...extensions.map((extension) => packageFile("x", extension)), ...packageFiles(4)];
    const created = await createPackage(accessToken, { ...gold, vendorPrice: "10", customerPrice: "0", addFiles });

    assert.deepEqual(getPaths(created), addFiles.map(({ gcsPath }) => gcsPath));
  });

  it("allows a name again in another category, and stores blank comments as none", async () => {
    const accessToken = await setUp();
    await createPackage(accessToken);
    const other = await createPackage(accessToken, { ...gold, serviceCategoryId: "sound", comments: " \n " });

    assert.equal((other as unknown as typeof gold).comments, null);
  });

  it("adds a file only once when it is listed twice", async () => {
    const accessToken = await setUp();
    const created = await createPackage(accessToken, { ...gold, addFiles: [packageFile("x"), packageFile("x")] });

    assert.deepEqual(getPaths(created), [packageFile("x").gcsPath]);
  });

  it("refuses a disabled category or grade, unknown ids and a grade that the category doesn't have", async () => {
    const accessToken = await setUp();
    await disableCategory("sound");
    await disableLink("lighting-b");

    for (const [changes, status, error] of [
      [{ serviceCategoryId: "sound" }, 400, categoryDisabled],
      [{ serviceGradeId: "b" }, 400, gradeDisabled],
      [{ serviceGradeId: "c" }, 400, gradeNotInCategory],
      [{ serviceCategoryId: "unknown" }, 404, "Service category not found."],
      [{ serviceGradeId: "unknown" }, 404, "Service grade not found."],
    ] as const) {
      const body = { ...gold, ...changes, addFiles: [packageFile("x")] };

      assertRefused(await send("post", "/service-packages", accessToken, body), status, error, JSON.stringify(changes));
    }

    assert.deepEqual(await readAll(), { packages: [], files: [] });
  });

  it("refuses a second package with the same name or combination, naming the name first", async () => {
    const accessToken = await setUp();
    const { id } = await createPackage(accessToken);

    for (const enabled of [true, false]) {
      await prisma.servicePackage.update({ where: { id }, data: { enabled } });
      const before = await readAll();

      for (const [changes, error] of [
        [{ name: " gOLD ", serviceGradeId: "b" }, nameTaken],
        [{ name: "Silver" }, combinationTaken],
        [{ name: "GOLD" }, nameTaken],
      ] as const) {
        const body = { ...gold, ...changes, addFiles: [packageFile("x")] };

        assertRefused(await send("post", "/service-packages", accessToken, body), 409, error, JSON.stringify(changes));
      }

      assert.deepEqual(await readAll(), before);
    }
  });

  it("names the name first also when different packages have the name and the combination", async () => {
    const accessToken = await setUp();
    await createPackage(accessToken, silver);
    await createPackage(accessToken, gold);

    assertRefused(
      await send("post", "/service-packages", accessToken, { ...gold, name: "Silver" }),
      409,
      nameTaken,
    );
  });

  it("answers 201 once and 409 once to two equal combinations at the same time", async () => {
    const accessToken = await setUp();

    for (let round = 0; round < 5; round += 1) {
      await prisma.servicePackage.deleteMany();
      const responses = await Promise.all(
        ["Gold", "Silver"].map((name) => send("post", "/service-packages", accessToken, { ...gold, name })),
      );
      const [created, refused] = responses.sort((first, second) => first.status - second.status);

      assert.equal(created!.status, 201);
      assertRefused(refused!, 409, combinationTaken);
      assert.equal(await prisma.servicePackage.count(), 1);
    }
  });
});

describe("invalid package data", () => {
  const priceError = (field: string) => `${field} must be from 0 to 99999999.99, with up to 2 decimal places.`;
  const typeError = "Attachments must be PDF, JPG, PNG, DOC or DOCX files.";
  const file = packageFile("x");

  const invalidPrices = [null, "", "abc", 100, "-1", "-0.01", "1.234", "1,000", "1e3", "100000000", "NaN"];

  // A PUT keeps a field that is left out.
  const missingFields: Array<[changes: object, error: string]> = [
    [{ name: undefined }, "Service package name must be a string."],
    [{ serviceCategoryId: undefined }, "serviceCategoryId must be a string."],
    [{ serviceGradeId: undefined }, "serviceGradeId must be a string."],
    [{ vendorPrice: undefined }, priceError("vendorPrice")],
    [{ customerPrice: undefined }, priceError("customerPrice")],
  ];

  const cases: Array<[changes: object | null, error: string]> = [
    [null, "body must be an object."],
    [{ name: null }, "Service package name must be a string."],
    [{ name: "  " }, "Service package name is required."],
    [{ name: "x".repeat(81) }, "Service package name must be 80 characters or fewer."],
    [{ name: "Go\0ld" }, "Service package name must not contain control characters."],
    [{ serviceCategoryId: null }, "serviceCategoryId must be a string."],
    [{ serviceGradeId: null }, "serviceGradeId must be a string."],
    [{ serviceGradeId: " " }, "serviceGradeId is required."],
    ...["vendorPrice", "customerPrice"].flatMap((field) =>
      invalidPrices.map((price): [object, string] => [{ [field]: price }, priceError(field)]),
    ),
    [{ comments: 7 }, "comments must be a string."],
    [{ comments: "x".repeat(501) }, "comments must be 500 characters or fewer."],
    [{ comments: "a\0b" }, "comments must not contain control characters."],
    [{ comments: "a\u001bb" }, "comments must not contain control characters."],
    [{ addFiles: file }, "addFiles must be an array."],
    [{ addFiles: ["x.pdf"] }, "addFiles[0] must be an object."],
    [{ addFiles: [file, { ...file, originalName: "a\nb.pdf" }] }, "originalName must not contain control characters."],
    [{ addFiles: [{ ...file, originalName: " " }] }, "originalName is required."],
    [{ addFiles: [{ ...file, sizeInBytes: 0 }] }, "An attachment is empty."],
    [{ addFiles: [{ ...file, sizeInBytes: maxSize + 1 }] }, "Each attachment must be 10 MB or smaller."],
    ...[undefined, "2048", 1.5, -1].map((sizeInBytes): [object, string] => [
      { addFiles: [{ ...file, sizeInBytes }] },
      "sizeInBytes must be a non-negative integer.",
    ]),
    [{ addFiles: [packageFile("x", "exe")] }, typeError],
    [{ addFiles: [packageFile("x", "pdfx")] }, typeError],
    ...[
      undefined,
      "documents/x.pdf",
      "documents/events/x.pdf",
      "/documents/service-packages/x.pdf",
      "documents/service-packages/.pdf",
      "documents/service-packages/../x.pdf",
      "documents/service-packages/a/b.pdf",
      "documents/service-packages/a b.pdf",
      "documents/service-packages/x.pdf\n",
      `documents/service-packages/${"x".repeat(65)}.pdf`,
    ].map((gcsPath): [object, string] => [{ addFiles: [{ ...file, gcsPath }] }, "gcsPath is invalid."]),
    [{ addFiles: packageFiles(11) }, tooManyFiles],
  ];

  it("is refused by POST and PUT, and changes nothing", async () => {
    const accessToken = await setUp();
    const { id } = await createPackage(accessToken, silver);
    const before = await readAll();

    for (const [changes, error] of cases) {
      const label = JSON.stringify(changes);

      for (const [method, url, body] of [
        ["post", "/service-packages", gold],
        ["put", `/service-packages/${id}`, silver],
      ] as const) {
        const response = await send(method, url, accessToken, changes === null ? undefined : { ...body, ...changes });

        assertRefused(response, 400, error, `${method} ${label}`);
      }
    }

    for (const [changes, error] of missingFields) {
      assertRefused(await send("post", "/service-packages", accessToken, { ...gold, ...changes }), 400, error);
    }

    for (const [removeFileIds, error] of [
      ["x", "removeFileIds must be an array."],
      [[""], "removeFileIds[0] is required."],
    ] as const) {
      const response = await send("put", `/service-packages/${id}`, accessToken, { ...silver, removeFileIds });

      assertRefused(response, 400, error);
    }

    assert.deepEqual(await readAll(), before);
  });

  it("doesn't include comments of exactly 500 characters, not counting outer spaces", async () => {
    const accessToken = await setUp();
    const comments = "x".repeat(500);
    const created = await createPackage(accessToken, { ...gold, comments: ` ${comments} ` });

    assert.equal((created as unknown as typeof gold).comments, comments);
  });
});

describe("PUT /service-packages/:id", () => {
  it("replaces the details, and keeps the switch, the files and the place in the list", async () => {
    const accessToken = await setUp();
    const created = await createPackage(accessToken, { ...gold, comments: "Old", addFiles: [packageFile("x")] });
    await prisma.servicePackage.update({ where: { id: created.id }, data: { enabled: false } });

    const saved = await savePackage(accessToken, created.id, {
      name: "Platinum",
      serviceCategoryId: "sound",
      serviceGradeId: "a",
      vendorPrice: "1",
      customerPrice: "2.5",
      comments: null,
      enabled: true,
    });

    assert.deepEqual(saved, {
      ...created,
      name: "Platinum",
      enabled: false,
      vendorPrice: "1.00",
      customerPrice: "2.50",
      comments: null,
      serviceCategory: { id: "sound", name: "Sound", enabled: true },
      updatedAt: saved.updatedAt,
    });
  });

  it("changes the fields that are sent, and keeps those that are left out", async () => {
    const accessToken = await setUp();
    let expected: object = await createPackage(accessToken, { ...gold, comments: "Old", addFiles: [packageFile("x")] });
    const { id } = expected as PackageResponse;

    for (const [changes, answered] of [
      [{}, {}],
      [{ name: "Platinum" }, { name: "Platinum" }],
      [{ vendorPrice: "0" }, { vendorPrice: "0.00" }],
      [{ customerPrice: "2.5" }, { customerPrice: "2.50" }],
      [{ serviceGradeId: "b" }, { serviceGrade: { id: "b", name: "B", enabled: true } }],
      [{ comments: "New" }, { comments: "New" }],
      [{ comments: null }, { comments: null }],
      [{ removeFileIds: [(expected as PackageResponse).files[0]!.id] }, { files: [] }],
    ] as const) {
      const saved = await savePackage(accessToken, id, changes);
      expected = { ...expected, ...answered, updatedAt: saved.updatedAt };

      assert.deepEqual(saved, expected);
    }
  });

  it("checks a name, category or grade that is sent alone against the ones that stay", async () => {
    const accessToken = await setUp();
    const { id } = await createPackage(accessToken, silver);
    await createPackage(accessToken, gold);
    await createPackage(accessToken, { ...silver, serviceCategoryId: "sound", serviceGradeId: "a" });
    const before = await readAll();

    for (const [changes, status, error] of [
      [{ name: "gold" }, 409, nameTaken],
      [{ serviceGradeId: "a" }, 409, combinationTaken],
      [{ serviceCategoryId: "sound" }, 400, gradeNotInCategory],
      [{ serviceCategoryId: "sound", serviceGradeId: "a" }, 409, nameTaken],
    ] as const) {
      assertRefused(await send("put", `/service-packages/${id}`, accessToken, changes), status, error);
    }

    assert.deepEqual(await readAll(), before);
  });

  it("keeps a disabled category and grade that are left out", async () => {
    const accessToken = await setUp();
    const { id } = await createPackage(accessToken);
    await disableCategory("lighting");
    await disableLink("lighting-a");

    assert.equal((await savePackage(accessToken, id, { name: "Renamed" })).name, "Renamed");
  });

  it("accepts its own name, category and grade, also when both are disabled by now", async () => {
    const accessToken = await setUp();
    const { id } = await createPackage(accessToken);
    await savePackage(accessToken, id, { ...gold, name: "GOLD" });
    await disableCategory("lighting");
    await disableLink("lighting-a");

    assert.equal((await savePackage(accessToken, id, { ...gold, vendorPrice: "7" })).name, "Gold");
    // The category stays, so only the new grade has to be enabled.
    await savePackage(accessToken, id, { ...gold, serviceGradeId: "b" });
    assertRefused(await send("put", `/service-packages/${id}`, accessToken, gold), 409, gradeDisabled);
  });

  it("refuses disabled, unknown and taken values, and then attaches and removes nothing", async () => {
    const accessToken = await setUp();
    const { id, files } = await createPackage(accessToken, { ...silver, addFiles: [packageFile("x")] });
    await createPackage(accessToken, gold);
    await prisma.serviceCategory.create({
      data: { id: "stage", name: "Stage", enabled: false, grades: { create: { id: "stage-b", serviceGradeId: "b" } } },
    });
    await prisma.serviceCategoryGrade.create({
      data: { id: "sound-b", serviceCategoryId: "sound", serviceGradeId: "b", enabled: false },
    });
    const before = await readAll();

    for (const [packageId, changes, status, error] of [
      [id, { serviceCategoryId: "stage" }, 409, categoryDisabled],
      // The grade stays the same, but it is disabled in the new category.
      [id, { serviceCategoryId: "sound" }, 409, gradeDisabled],
      [id, { serviceGradeId: "c" }, 400, gradeNotInCategory],
      [id, { serviceCategoryId: "unknown" }, 404, "Service category not found."],
      [id, { serviceGradeId: "unknown" }, 404, "Service grade not found."],
      ["unknown", {}, 404, "Service package not found."],
      [id, { name: "gold" }, 409, nameTaken],
      [id, { serviceGradeId: "a" }, 409, combinationTaken],
      [id, { name: "gold", serviceGradeId: "a" }, 409, nameTaken],
    ] as const) {
      const response = await send("put", `/service-packages/${packageId}`, accessToken, {
        ...silver,
        ...changes,
        addFiles: [packageFile("new")],
        removeFileIds: [files[0]!.id],
      });

      assertRefused(response, status, error, JSON.stringify(changes));
    }

    assert.deepEqual(await readAll(), before);
  });

  it("changes only the listed files, and gives the same result when it is sent twice", async () => {
    const accessToken = await setUp();
    const { id, files } = await createPackage(accessToken, { ...gold, addFiles: packageFiles(3) });
    const other = await createPackage(accessToken, { ...silver, addFiles: [packageFile("other")] });
    const body = { ...gold, addFiles: packageFiles(2, "new"), removeFileIds: [files[1]!.id] };
    const first = await savePackage(accessToken, id, body);

    assert.deepEqual(first.files.slice(0, 2), [files[0], files[2]]);
    assert.deepEqual(getPaths(first).slice(2), body.addFiles.map(({ gcsPath }) => gcsPath));

    const second = await savePackage(accessToken, id, body);

    assert.deepEqual(second, { ...first, updatedAt: second.updatedAt });

    const list = (await send("get", "/service-packages", accessToken)).body.servicePackages;
    assert.deepEqual(list, [other, second]);
  });

  it("counts the files that stay and the new ones, up to 10", async () => {
    const accessToken = await setUp();
    const { id, files } = await createPackage(accessToken, { ...gold, addFiles: packageFiles(10) });
    const before = await readAll();
    const body = { ...gold, addFiles: packageFiles(2, "new") };
    const saveFiles = (removeFileIds: string[]) =>
      send("put", `/service-packages/${id}`, accessToken, { ...body, removeFileIds });

    assertRefused(await saveFiles([files[0]!.id]), 400, tooManyFiles);
    assert.deepEqual(await readAll(), before);
    assert.equal((await saveFiles([files[0]!.id, files[1]!.id])).body.servicePackage.files.length, 10);
  });

  it("removes the last file and keeps the package", async () => {
    const accessToken = await setUp();
    const created = await createPackage(accessToken, { ...gold, addFiles: [packageFile("x")] });
    const saved = await savePackage(accessToken, created.id, { ...gold, removeFileIds: [created.files[0]!.id] });

    assert.deepEqual(saved, { ...created, files: [], updatedAt: saved.updatedAt });
    assert.equal(await prisma.file.count(), 0);
  });

  it("refuses files of something else, and changes nothing", async () => {
    const accessToken = await setUp();
    const { id, files } = await createPackage(accessToken, { ...gold, addFiles: [packageFile("x")] });
    const other = await createPackage(accessToken, { ...silver, addFiles: [packageFile("other")] });
    const loose = await prisma.file.create({
      data: { gcsPath: packageFile("loose").gcsPath, extension: "pdf", originalName: "loose.pdf" },
    });
    const before = await readAll();

    for (const [changes, status, error] of [
      [{ removeFileIds: [files[0]!.id, other.files[0]!.id] }, 404, "Attachment not found."],
      [{ removeFileIds: [files[0]!.id, loose.id] }, 404, "Attachment not found."],
      [{ removeFileIds: [files[0]!.id], addFiles: [packageFile("new"), packageFile("other")] }, 409, pathTaken],
      [{ removeFileIds: [files[0]!.id], addFiles: [packageFile("new"), packageFile("loose")] }, 409, pathTaken],
    ] as const) {
      const response = await send("put", `/service-packages/${id}`, accessToken, {
        ...gold,
        name: "Changed",
        ...changes,
      });

      assertRefused(response, status, error, JSON.stringify(changes));
      assert.deepEqual(await readAll(), before);
    }
  });
});

describe("the stored files of a package's attachments", () => {
  const files = packageFiles(3);
  const paths = files.map(({ gcsPath }) => gcsPath);

  const createStoredPackage = async (accessToken: string): Promise<PackageResponse> => {
    paths.forEach((path) => storage.add(path));

    return createPackage(accessToken, { ...gold, addFiles: files });
  };

  it("are deleted once the package is saved without them", async () => {
    const accessToken = await setUp();
    const created = await createStoredPackage(accessToken);
    let recordsAtDeletion = -1;
    storage.beforeRemove = async () => {
      recordsAtDeletion = await prisma.file.count();
    };
    const body = { removeFileIds: [created.files[1]!.id] };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      assert.deepEqual(getPaths(await savePackage(accessToken, created.id, body)), [paths[0], paths[2]]);
      assert.deepEqual([...storage.files.keys()], [paths[0], paths[2]]);
      assert.equal(recordsAtDeletion, 2);
    }

    // The app asks for the same deletion itself.
    const response = await send("post", "/stored-files/deletions", accessToken, { gcsPath: paths[1] });
    assert.equal(response.status, 204, response.text);
  });

  it("stay when the save is refused", async () => {
    const accessToken = await setUp();
    const created = await createStoredPackage(accessToken);
    const other = await createPackage(accessToken, { ...silver, addFiles: [packageFile("other")] });

    for (const [changes, status] of [
      [{ removeFileIds: [created.files[0]!.id], addFiles: [packageFile("other")] }, 409],
      [{ removeFileIds: [created.files[0]!.id, other.files[0]!.id] }, 404],
      [{ removeFileIds: [created.files[0]!.id], addFiles: packageFiles(9, "new") }, 400],
    ] as const) {
      assert.equal((await send("put", `/service-packages/${created.id}`, accessToken, changes)).status, status);
    }

    assert.deepEqual([...storage.files.keys()], paths);
    assert.deepEqual(storage.calls, []);
  });

  it("stay when the same save attaches them again", async () => {
    const accessToken = await setUp();
    const created = await createStoredPackage(accessToken);
    const body = { removeFileIds: [created.files[0]!.id], addFiles: [files[0]] };

    assert.equal((await savePackage(accessToken, created.id, body)).files.length, 3);
    assert.deepEqual([...storage.files.keys()], paths);
  });

  for (const operation of ["find", "remove"] as const) {
    it(`don't fail the save when the storage fails to ${operation} one`, async (context) => {
      context.mock.method(console, "error", () => undefined);
      const accessToken = await setUp();
      const created = await createStoredPackage(accessToken);
      storage.failures.set(operation, new Error("no"));

      const saved = await savePackage(accessToken, created.id, { removeFileIds: [created.files[0]!.id] });

      assert.deepEqual(getPaths(saved), paths.slice(1));
      assert.equal(await prisma.file.count(), 2);
      assert.ok(storage.calls.includes(operation));
      assert.deepEqual([...storage.files.keys()], paths);
    });
  }
});

describe("PATCH /service-packages/:id", () => {
  it("changes only the switch, also while the category and grade are disabled", async () => {
    const accessToken = await setUp();
    const created = await createPackage(accessToken, { ...gold, addFiles: [packageFile("x")] });
    await disableCategory("lighting");
    await disableLink("lighting-a");

    for (const enabled of [false, true]) {
      const response = await send("patch", `/service-packages/${created.id}`, accessToken, { enabled, name: "Changed" });

      assert.equal(response.status, 200, response.text);
      assert.deepEqual(response.body, {
        servicePackage: {
          ...created,
          enabled,
          serviceCategory: { id: "lighting", name: "Lighting", enabled: false },
          serviceGrade: { id: "a", name: "A", enabled: false },
          updatedAt: response.body.servicePackage.updatedAt,
        },
      });
    }
  });

  it("refuses an unknown package and a switch that isn't a boolean", async () => {
    const accessToken = await setUp();
    const { id } = await createPackage(accessToken);

    assertRefused(
      await send("patch", "/service-packages/unknown", accessToken, { enabled: false }),
      404,
      "Service package not found.",
    );

    for (const enabled of [undefined, null, "false"]) {
      assertRefused(
        await send("patch", `/service-packages/${id}`, accessToken, { enabled }),
        400,
        "enabled must be a boolean.",
      );
    }
  });
});

describe("a package that is saved while something else changes", () => {
  // Runs the change in an open transaction, sends the requests one after another, and commits once each is waiting.
  const sendDuring = async (
    change: (transactionClient: Prisma.TransactionClient) => Promise<unknown>,
    requests: Array<[blockedStatement: string, request: () => ReturnType<typeof send>]>,
  ) => {
    const pending: Array<Promise<{ status: number; body: { servicePackage: PackageResponse } }>> = [];

    await prisma.$transaction(async (transactionClient) => {
      await change(transactionClient);

      for (const [blockedStatement, request] of requests) {
        // Calling then() is what sends it.
        pending.push(request().then((response) => response));
        await waitForBlockedStatement(blockedStatement);
      }
    });

    return Promise.all(pending);
  };

  // As saving categories does.
  const lockLighting = (transactionClient: Prisma.TransactionClient) =>
    transactionClient.$queryRaw`SELECT "id" FROM "ServiceCategory" WHERE "id" = 'lighting' FOR NO KEY UPDATE`;

  const packageLock = 'SELECT "serviceCategoryId", "serviceGradeId", "name" FROM "ServicePackage"';
  const categoryLock = 'SELECT "enabled" FROM "ServiceCategory"';
  const linkLock = 'SELECT "enabled" FROM "ServiceCategoryGrade"';
  const savesLock = "SELECT pg_advisory_xact_lock";
  const packageInsert = 'INSERT INTO "public"."ServicePackage"';
  const fileInsert = 'INSERT INTO "public"."File"';
  const switchUpdate = 'UPDATE "public"."ServicePackage"';

  it("sees that its category or grade has just been disabled", async () => {
    const accessToken = await setUp();

    for (const [change, blockedStatement, error] of [
      [disableLink.bind(null, "lighting-a"), linkLock, gradeDisabled],
      [disableCategory.bind(null, "lighting"), categoryLock, categoryDisabled],
    ] as const) {
      const [response] = await sendDuring(change, [
        [blockedStatement, () => send("post", "/service-packages", accessToken, gold)],
      ]);

      assertRefused(response!, 400, error);
    }

    assert.equal(await prisma.servicePackage.count(), 0);
  });

  it("is refused when its category has just lost the grade", async () => {
    const accessToken = await setUp();
    const { id } = await createPackage(accessToken, silver);

    for (const request of [
      () => send("post", "/service-packages", accessToken, gold),
      () => send("put", `/service-packages/${id}`, accessToken, { ...silver, serviceGradeId: "a" }),
    ]) {
      await prisma.serviceCategoryGrade.upsert({
        where: { id: "lighting-a" },
        create: { id: "lighting-a", serviceCategoryId: "lighting", serviceGradeId: "a" },
        update: { serviceGradeId: "a" },
      });

      const [response] = await sendDuring(
        async (transactionClient) => {
          await lockLighting(transactionClient);
          await transactionClient.serviceCategoryGrade.delete({ where: { id: "lighting-a" } });
          await transactionClient.serviceCategoryGrade.create({
            data: { id: "lighting-a", serviceCategoryId: "lighting", serviceGradeId: "c" },
          });
        },
        [[categoryLock, request]],
      );

      assertRefused(response!, 400, gradeNotInCategory);
    }
  });

  // The other transactions here don't take the lock that saves take, so only the unique indexes can refuse.
  it("is refused when its name, combination or file path has just been taken", async () => {
    const accessToken = await setUp();
    const file = { ...packageFile("x"), extension: "pdf" };

    for (const [change, blockedStatement, error] of [
      [
        (client) => client.servicePackage.create({ data: { ...silver, name: "GOLD" } }),
        packageInsert,
        nameTaken,
      ],
      [
        (client) => client.servicePackage.create({ data: { ...gold, name: "Silver" } }),
        packageInsert,
        combinationTaken,
      ],
      [(client) => client.file.create({ data: file }), fileInsert, pathTaken],
    ] satisfies Array<[Parameters<typeof sendDuring>[0], string, string]>) {
      await prisma.servicePackage.deleteMany();

      const [response] = await sendDuring(change, [
        [
          blockedStatement,
          () => send("post", "/service-packages", accessToken, { ...gold, addFiles: [packageFile("x")] }),
        ],
      ]);

      assertRefused(response!, 409, error);
    }
  });

  it("compares with the grade that the package has once nobody else is changing it", async () => {
    const accessToken = await setUp();
    const { id } = await createPackage(accessToken);
    await disableLink("lighting-a");

    const [response] = await sendDuring(
      (transactionClient) => transactionClient.servicePackage.update({ where: { id }, data: { serviceGradeId: "b" } }),
      [[packageLock, () => send("put", `/service-packages/${id}`, accessToken, gold)]],
    );

    assertRefused(response!, 409, gradeDisabled);
  });

  it("keeps both changes when two people change different fields", async () => {
    const accessToken = await setUp();
    const created = await createPackage(accessToken, { ...gold, comments: "Old" });
    const save = (changes: object) => send("put", `/service-packages/${created.id}`, accessToken, changes);

    const responses = await sendDuring(
      (transactionClient) =>
        transactionClient.$queryRaw`SELECT 1 FROM "ServicePackage" WHERE "id" = ${created.id} FOR UPDATE`,
      [
        [packageLock, () => save({ vendorPrice: "7", serviceGradeId: "b" })],
        [savesLock, () => save({ name: "Renamed", addFiles: [packageFile("x")] })],
      ],
    );

    assert.deepEqual(responses.map(({ status }) => status), [200, 200]);
    const { packages, files } = await readAll();
    assert.deepEqual(
      packages.map(({ name, serviceGradeId, vendorPrice, customerPrice, comments }) => [
        name,
        serviceGradeId,
        vendorPrice.toFixed(2),
        customerPrice.toFixed(2),
        comments,
      ]),
      [["Renamed", "b", "7.00", "120000.00", "Old"]],
    );
    assert.deepEqual(files.map(({ gcsPath }) => gcsPath), [packageFile("x").gcsPath]);
  });

  it("keeps a switch that has just been changed", async () => {
    const accessToken = await setUp();
    const { id } = await createPackage(accessToken);

    const [response] = await sendDuring(
      (transactionClient) => transactionClient.servicePackage.update({ where: { id }, data: { enabled: false } }),
      [[packageLock, () => send("put", `/service-packages/${id}`, accessToken, { ...gold, name: "Changed" })]],
    );

    assert.deepEqual(
      [response!.status, response!.body.servicePackage.name, response!.body.servicePackage.enabled],
      [200, "Changed", false],
    );
  });

  it("keeps its new details when its switch is changed meanwhile", async () => {
    const accessToken = await setUp();
    const { id } = await createPackage(accessToken);

    const responses = await sendDuring(
      lockLighting,
      [
        [categoryLock, () => send("put", `/service-packages/${id}`, accessToken, { ...gold, name: "Changed" })],
        [switchUpdate, () => send("patch", `/service-packages/${id}`, accessToken, { enabled: false })],
      ],
    );

    assert.deepEqual(
      responses.map(({ status, body }) => [status, body.servicePackage.name, body.servicePackage.enabled]),
      [
        [200, "Changed", true],
        [200, "Changed", false],
      ],
    );
  });

  it("waits for another save, so two that add the same files in another order can't block each other", async () => {
    const accessToken = await setUp();
    const files = [packageFile("x"), packageFile("y")];

    const [first, second] = await sendDuring(
      lockLighting,
      [
        [categoryLock, () => send("post", "/service-packages", accessToken, { ...gold, addFiles: files })],
        [
          "SELECT pg_advisory_xact_lock",
          () =>
            send("post", "/service-packages", accessToken, {
              ...gold,
              serviceCategoryId: "sound",
              addFiles: [...files].reverse(),
            }),
        ],
      ],
    );

    assert.equal(first!.status, 201);
    assertRefused(second!, 409, pathTaken);
  });

  it("is refused, without an error, when two packages take each other's name or grade at the same time", async () => {
    const accessToken = await setUp();
    const { id: goldId } = await createPackage(accessToken, gold);
    const { id: silverId } = await createPackage(accessToken, silver);
    const before = await readAll();

    for (const [field, error] of [
      ["name", nameTaken],
      ["serviceGradeId", combinationTaken],
    ] as const) {
      for (let round = 0; round < 5; round += 1) {
        const responses = await Promise.all([
          send("put", `/service-packages/${goldId}`, accessToken, { ...gold, [field]: silver[field] }),
          send("put", `/service-packages/${silverId}`, accessToken, { ...silver, [field]: gold[field] }),
        ]);

        responses.forEach((response) => assertRefused(response, 409, error));
      }
    }

    assert.deepEqual(await readAll(), before);
  });

  it("and a save of its category never end in a server error", async () => {
    const accessToken = await authenticateAs("ADMIN");
    await createCatalogue();

    for (let round = 0; round < 10; round += 1) {
      await prisma.servicePackage.deleteMany();
      await prisma.serviceCategoryGrade.update({ where: { id: "lighting-a" }, data: { serviceGradeId: "a" } });

      const [added, category] = await Promise.all([
        send("post", "/service-packages", accessToken, gold),
        send("patch", "/service-categories", accessToken, {
          update: [{ id: "lighting", updateGrades: [{ id: "lighting-a", serviceGradeId: "c" }] }],
        }),
      ]);

      assert.ok(
        (added.status === 201 && category.status === 409) || (added.status === 400 && category.status === 200),
        `${added.status} ${added.text} ${category.status}`,
      );
    }
  });
});

describe("a package's file elsewhere", () => {
  const createEventBooking = async () => {
    const eventStatus = await prisma.eventStatus.create({ data: { name: "Enquiry" } });
    const eventType = await prisma.eventType.create({ data: { name: "Wedding" } });

    return prisma.eventBooking.create({
      data: {
        mode: "PHONE_IN",
        eventStatusId: eventStatus.id,
        eventTypeId: eventType.id,
        bookingStart: new Date("2026-04-20T10:00:00.000Z"),
        bookingEnd: new Date("2026-04-20T12:00:00.000Z"),
        customerName: "Priya Sharma",
        phoneNumber1: "9876543210",
      },
    });
  };

  it("can't become an event's document or a payment's proof", async () => {
    const accessToken = await setUp();
    const { files } = await createPackage(accessToken, { ...gold, addFiles: [packageFile("x")] });
    const { id: eventBookingId } = await createEventBooking();
    const service = await prisma.service.create({
      data: {
        eventBooking: { connect: { id: eventBookingId } },
        serviceProvider: { create: { name: "Lights", commissionRate: 10 } },
      },
    });
    const details = { mode: "UPI", amount: "10.00", date: "2026-04-12", serviceId: service.id };
    const payment = await prisma.payment.create({
      data: { ...details, mode: "UPI", date: new Date("2026-04-12"), kind: "CUSTOMER" },
    });
    const before = await readAll();

    assertRefused(
      await send("post", "/files", accessToken, { gcsPath: files[0]!.gcsPath, extension: "pdf", eventBookingId }),
      400,
      "This file isn't a document of this event.",
    );

    for (const [method, url] of [
      ["post", "/payments"],
      ["put", `/payments/${payment.id}`],
    ] as const) {
      assertRefused(
        await send(method, url, accessToken, {
          ...details,
          kind: "CUSTOMER",
          requestId: crypto.randomUUID(),
          paymentProofFileId: files[0]!.id,
        }),
        404,
        "File not found.",
        method,
      );
    }

    assert.deepEqual(await readAll(), before);
    assert.deepEqual(await prisma.payment.findMany(), [payment]);
  });
});
