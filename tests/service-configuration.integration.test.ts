import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  saveServiceConfiguration,
  type ServiceConfigurationInput,
} from "../src/event-booking/service-configuration.js";
import type { EventStatusType } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import {
  api,
  authenticateAs,
  bookable,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

const noCategory = "Choose at least one service category before booking this event.";
const noMode = "Choose a service mode before booking this event.";
const noVendor = "Choose at least one vendor before booking this event.";
const noPackage = (category: string) => `Choose a package for ${category} before booking this event.`;
const packageInUse = "This package is used by an event. Add a new package instead.";
const lockPackages = 'SELECT "id", "name", "serviceCategoryId"';

type Choices = ServiceConfigurationInput["categories"];

const alaCarte = (...ids: string[]): ServiceConfigurationInput => ({
  mode: "ALA_CARTE",
  categories: ids.map((serviceCategoryId) => ({ serviceCategoryId, servicePackageId: null })),
});

const packageDriven = (packageByCategory: Record<string, string | null>): ServiceConfigurationInput => ({
  mode: "PACKAGE_DRIVEN",
  categories: Object.entries(packageByCategory).map(([serviceCategoryId, servicePackageId]) => ({
    serviceCategoryId,
    servicePackageId,
  })),
});

const none: ServiceConfigurationInput = { mode: null, categories: [] };

// Lighting has the packages Gold (grade A) and Silver (grade B), and Sound has Basic (grade A). The vendors are Lamps
// and Speakers. Ids are the names in small letters.
const createCatalogue = async () => {
  await prisma.serviceGrade.createMany({ data: ["A", "B"].map((name) => ({ id: name.toLowerCase(), name })) });
  await prisma.serviceCategory.createMany({
    data: ["Sound", "Lighting"].map((name) => ({ id: name.toLowerCase(), name })),
  });
  await prisma.serviceCategoryGrade.createMany({
    data: ["lighting", "sound"].flatMap((serviceCategoryId) =>
      ["a", "b"].map((serviceGradeId) => ({
        id: `${serviceCategoryId}-${serviceGradeId}`,
        serviceCategoryId,
        serviceGradeId,
      })),
    ),
  });
  await prisma.servicePackage.createMany({
    data: [
      ["Gold", "lighting", "a", "100", "150.5"],
      ["Silver", "lighting", "b", "60", "90"],
      ["Basic", "sound", "a", "20", "30"],
    ].map(([name, serviceCategoryId, serviceGradeId, vendorPrice, customerPrice]) => ({
      id: name!.toLowerCase(),
      name: name!,
      serviceCategoryId: serviceCategoryId!,
      serviceGradeId: serviceGradeId!,
      vendorPrice: vendorPrice!,
      customerPrice: customerPrice!,
    })),
  });
  await prisma.serviceProvider.createMany({
    data: ["Lamps", "Speakers"].map((name) => ({ id: name.toLowerCase(), name, commissionRate: 10 })),
  });
};

const createStatus = async (type: EventStatusType, name = `${type} ${crypto.randomUUID()}`): Promise<string> =>
  (await prisma.eventStatus.create({ data: { name, type } })).id;

const createEvent = async (
  statusType: EventStatusType,
  { configuration = none, vendorIds = [] }: { configuration?: ServiceConfigurationInput; vendorIds?: string[] } = {},
): Promise<string> => {
  const eventType = await prisma.eventType.create({ data: { name: `Type ${crypto.randomUUID()}` } });
  const { id } = await prisma.eventBooking.create({
    data: {
      mode: "PHONE_IN",
      eventStatusId: await createStatus(statusType),
      eventTypeId: eventType.id,
      bookingStart: new Date("2027-04-20T10:00:00.000Z"),
      bookingEnd: new Date("2027-04-20T12:00:00.000Z"),
      customerName: "Priya Sharma",
      phoneNumber1: "9876543210",
      serviceProviders: { connect: vendorIds.map((vendorId) => ({ id: vendorId })) },
      services: { create: vendorIds.map((serviceProviderId) => ({ serviceProviderId })) },
    },
  });
  await configure(id, configuration);

  return id;
};

const configure = (eventId: string, configuration: ServiceConfigurationInput) =>
  prisma.$transaction((tx) => saveServiceConfiguration(tx, eventId, configuration));

const readEvent = (id: string) =>
  prisma.eventBooking.findUniqueOrThrow({
    where: { id },
    include: {
      serviceProviders: { orderBy: { id: "asc" } },
      services: { orderBy: { id: "asc" } },
      serviceCategories: { orderBy: { serviceCategoryId: "asc" } },
    },
  });

// Each category as "category package vendor-price customer-price".
const readConfiguration = async (id: string) => {
  const { serviceMode, serviceCategories } = await readEvent(id);

  return [
    serviceMode,
    ...serviceCategories.map((row) =>
      [
        row.serviceCategoryId,
        row.servicePackageId,
        row.packageVendorPrice?.toFixed(2),
        row.packageCustomerPrice?.toFixed(2),
      ]
        .filter(Boolean)
        .join(" "),
    ),
  ];
};

const readVendorIds = async (id: string) =>
  (await readEvent(id)).services.map(({ serviceProviderId }) => serviceProviderId).sort();

const send = (method: "get" | "put" | "patch", url: string, accessToken: string, body?: object) =>
  api[method](url).set("Authorization", `Bearer ${accessToken}`).send(body);

// As an app sends it that knows nothing of the service configuration. The event keeps what isn't in the changes.
const put = async (
  accessToken: string,
  id: string,
  changes: { eventStatusId?: string; customerName?: string; serviceProviderIds?: string[] } = {},
) => {
  const { mode, eventTypeId, bookingStart, bookingEnd, customerName, phoneNumber1 } = await readEvent(id);

  return send("put", `/event-bookings/${id}`, accessToken, {
    mode,
    eventTypeId,
    bookingStart,
    bookingEnd,
    customerName,
    phoneNumber1,
    serviceProviderIds: await readVendorIds(id),
    ...changes,
  });
};

const patchStatus = (accessToken: string, id: string, eventStatusId: string) =>
  send("patch", `/event-bookings/${id}/status`, accessToken, { eventStatusId });

const changeStatusBy = {
  "PUT /event-bookings/:id": (accessToken: string, id: string, eventStatusId: string) =>
    put(accessToken, id, { eventStatusId }),
  "PATCH /event-bookings/:id/status": patchStatus,
};

type Response = Awaited<ReturnType<typeof patchStatus>>;

const assertSaved = (response: Response, label?: string) =>
  assert.equal(response.status, 200, `${label ?? ""} ${response.text}`);

const assertIncomplete = (response: Response, error: string) =>
  assert.deepEqual([response.status, response.body], [409, { error, code: "SERVICES_INCOMPLETE" }], error);

const setUp = async () => {
  await createCatalogue();

  return authenticateAs("MANAGER");
};

describe("the service configuration of an event", () => {
  it("is empty until it is chosen, and is then returned by category name, without prices", async () => {
    const accessToken = await setUp();
    const id = await createEvent("PURSUIT");
    const read = async () => {
      const response = await send("get", `/event-bookings/${id}`, accessToken);
      assert.equal(response.status, 200, response.text);
      assert.doesNotMatch(response.text, /price|serviceMode|serviceCategories/iu);

      return response.body.eventBooking.serviceConfiguration;
    };

    assert.deepEqual(await read(), { mode: null, categories: [] });

    await configure(id, packageDriven({ sound: null, lighting: "gold" }));
    await prisma.servicePackage.update({ where: { id: "gold" }, data: { enabled: false } });

    assert.deepEqual(await read(), {
      mode: "PACKAGE_DRIVEN",
      categories: [
        {
          serviceCategory: { id: "lighting", name: "Lighting", enabled: true },
          servicePackage: { id: "gold", name: "Gold", enabled: false, serviceGrade: { id: "a", name: "A" } },
        },
        { serviceCategory: { id: "sound", name: "Sound", enabled: true }, servicePackage: null },
      ],
    });
  });

  it("stays when a request that doesn't know it replaces the event", async () => {
    const accessToken = await setUp();
    const id = await createEvent("PURSUIT", {
      configuration: packageDriven({ lighting: "gold", sound: null }),
      vendorIds: ["lamps"],
    });
    const before = await readEvent(id);

    assertSaved(await put(accessToken, id, { customerName: "Ananya Rao", serviceProviderIds: ["speakers"] }));

    const after = await readEvent(id);
    assert.equal(after.customerName, "Ananya Rao");
    assert.deepEqual(await readVendorIds(id), ["speakers"]);
    assert.equal(after.serviceMode, "PACKAGE_DRIVEN");
    assert.deepEqual(after.serviceCategories, before.serviceCategories);
  });

  it("loses an unticked category with its package, and keeps the vendors and the other categories", async () => {
    await createCatalogue();
    const id = await createEvent("PURSUIT", {
      configuration: packageDriven({ lighting: "gold", sound: "basic" }),
      vendorIds: ["lamps", "speakers"],
    });
    const before = await readEvent(id);

    await configure(id, packageDriven({ sound: "basic" }));

    const after = await readEvent(id);
    assert.deepEqual(await readConfiguration(id), ["PACKAGE_DRIVEN", "sound basic 20.00 30.00"]);
    assert.deepEqual(after.serviceCategories, before.serviceCategories.slice(1));
    assert.deepEqual(after.services, before.services);
    assert.deepEqual(after.serviceProviders, before.serviceProviders);
  });

  it("loses its packages when it becomes Ala-Carte, and all of it when nothing is chosen any more", async () => {
    await createCatalogue();
    const id = await createEvent("PURSUIT", { configuration: packageDriven({ lighting: "gold" }) });

    await configure(id, alaCarte("lighting", "sound"));
    assert.deepEqual(await readConfiguration(id), ["ALA_CARTE", "lighting", "sound"]);

    await configure(id, none);
    assert.deepEqual(await readConfiguration(id), [null]);
  });

  it("keeps the prices of the day a package was chosen, until another package is", async () => {
    const accessToken = await setUp();
    const id = await createEvent("PURSUIT", { configuration: packageDriven({ lighting: "gold", sound: null }) });
    assert.deepEqual(await readConfiguration(id), ["PACKAGE_DRIVEN", "lighting gold 100.00 150.50", "sound"]);

    assertSaved(
      await send("put", "/service-packages/gold", accessToken, {
        name: "Gold plus",
        serviceCategoryId: "lighting",
        serviceGradeId: "a",
        vendorPrice: "500",
        customerPrice: "700",
        comments: null,
      }),
    );
    await configure(id, packageDriven({ lighting: "gold", sound: "basic" }));
    assert.deepEqual(await readConfiguration(id), [
      "PACKAGE_DRIVEN",
      "lighting gold 100.00 150.50",
      "sound basic 20.00 30.00",
    ]);

    await configure(id, packageDriven({ lighting: "silver" }));
    assert.deepEqual(await readConfiguration(id), ["PACKAGE_DRIVEN", "lighting silver 60.00 90.00"]);

    await configure(id, packageDriven({ lighting: "gold" }));
    assert.deepEqual(await readConfiguration(id), ["PACKAGE_DRIVEN", "lighting gold 500.00 700.00"]);
  });

  it("refuses what can't be chosen, and saves nothing", async () => {
    await createCatalogue();
    await prisma.serviceCategory.create({ data: { id: "tent", name: "Tent", enabled: false } });
    const id = await createEvent("PURSUIT", { configuration: alaCarte("sound") });
    const before = await readEvent(id);
    const lighting = (servicePackageId: string): Choices => [{ serviceCategoryId: "lighting", servicePackageId }];

    for (const [input, statusCode, message] of [
      [packageDriven({ lighting: "basic" }), 400, "This service package isn't in this service category."],
      [{ mode: "ALA_CARTE", categories: lighting("gold") }, 400, "Packages can only be chosen in Package Driven mode."],
      [{ mode: null, categories: lighting("gold") }, 400, "Packages can only be chosen in Package Driven mode."],
      [alaCarte("lighting", "missing"), 404, "Service category not found."],
      [packageDriven({ lighting: "missing" }), 404, "Service package not found."],
      [alaCarte("lighting", "tent"), 409, "The service category Tent is disabled. Choose another."],
    ] as const) {
      await assert.rejects(configure(id, input), { name: "HttpError", statusCode, message }, message);
      assert.deepEqual(await readEvent(id), before, message);
    }
  });

  for (const [title, disable, message] of [
    [
      "package",
      () => prisma.servicePackage.update({ where: { id: "gold" }, data: { enabled: false } }),
      "The package Gold for Lighting is disabled. Choose another.",
    ],
    [
      "grade",
      () => prisma.serviceCategoryGrade.update({ where: { id: "lighting-a" }, data: { enabled: false } }),
      "The grade of the package Gold for Lighting is disabled. Choose another package.",
    ],
    [
      "category",
      () => prisma.serviceCategory.update({ where: { id: "lighting" }, data: { enabled: false } }),
      "The service category Lighting is disabled. Choose another.",
    ],
  ] as const) {
    it(`keeps a disabled ${title} where it is saved, and refuses to choose it anew`, async () => {
      const accessToken = await setUp();
      const chosen = packageDriven({ lighting: "gold" });
      const id = await createEvent("PURSUIT", { configuration: chosen });
      const otherId = await createEvent("PURSUIT");
      await disable();

      await configure(id, packageDriven({ lighting: "gold", sound: "basic" }));
      assertSaved(await patchStatus(accessToken, id, await createStatus("CONFIRMED")));
      assert.deepEqual(await readConfiguration(id), [
        "PACKAGE_DRIVEN",
        "lighting gold 100.00 150.50",
        "sound basic 20.00 30.00",
      ]);

      await assert.rejects(configure(otherId, chosen), { statusCode: 409, message });
      assert.deepEqual(await readConfiguration(otherId), [null]);

      await configure(id, packageDriven({ sound: "basic" }));
      await assert.rejects(configure(id, chosen), { statusCode: 409, message });
    });
  }

  it("waits for a change to a package that is being saved, and then goes by it", async () => {
    await createCatalogue();
    const id = await createEvent("PURSUIT");

    for (const [data, message] of [
      [{ enabled: false }, "The package Gold for Lighting is disabled. Choose another."],
      [{ enabled: true, serviceCategoryId: "sound", serviceGradeId: "b" }, "This service package isn't in this service category."],
    ] as const) {
      let refused: Promise<void> | undefined;

      await prisma.$transaction(async (tx) => {
        await tx.servicePackage.update({ where: { id: "gold" }, data });
        refused = assert.rejects(configure(id, packageDriven({ lighting: "gold" })), { message });
        await waitForBlockedStatement(lockPackages);
      });

      await refused;
      assert.deepEqual(await readConfiguration(id), [null]);
    }
  });

  it("goes with its event, and keeps its categories and packages from being deleted", async () => {
    await createCatalogue();
    const id = await createEvent("PURSUIT", { configuration: packageDriven({ lighting: "gold", sound: null }) });

    await assert.rejects(prisma.servicePackage.delete({ where: { id: "gold" } }), { code: "P2003" });
    await prisma.servicePackage.delete({ where: { id: "basic" } });
    await prisma.serviceCategoryGrade.deleteMany({ where: { serviceCategoryId: "sound" } });
    await assert.rejects(prisma.serviceCategory.delete({ where: { id: "sound" } }), { code: "P2003" });

    await prisma.eventBooking.delete({ where: { id } });
    assert.equal(await prisma.eventServiceCategory.count(), 0);
    await prisma.servicePackage.delete({ where: { id: "gold" } });
  });

  it("can't be stored with a package of another category, or with prices that don't go with a package", async () => {
    await createCatalogue();
    const eventBookingId = await createEvent("PURSUIT");
    const prices = { packageVendorPrice: "1", packageCustomerPrice: "2" };

    for (const [data, reason] of [
      [{ servicePackageId: "basic", ...prices }, /Foreign key constraint/u],
      [{ servicePackageId: "gold" }, /EventServiceCategory_package_prices_check/u],
      [{ servicePackageId: "gold", packageVendorPrice: "1" }, /EventServiceCategory_package_prices_check/u],
      [{ servicePackageId: "gold", packageCustomerPrice: "2" }, /EventServiceCategory_package_prices_check/u],
      [prices, /EventServiceCategory_package_prices_check/u],
    ] as const) {
      await assert.rejects(
        prisma.eventServiceCategory.create({ data: { eventBookingId, serviceCategoryId: "lighting", ...data } }),
        reason,
      );
    }
  });
});

describe("booking an event", () => {
  for (const [title, change] of Object.entries(changeStatusBy)) {
    for (const from of ["PURSUIT", "CANCELLED"] as const) {
      it(`needs complete services when it moves from ${from} by ${title}`, async () => {
        const accessToken = await setUp();
        // One that a user added, not the default Booked.
        const confirmedId = await createStatus("CONFIRMED", "Advance paid");

        for (const [configuration, vendorIds, error] of [
          [none, ["lamps"], noCategory],
          [{ mode: "ALA_CARTE", categories: [] }, ["lamps"], noCategory],
          [{ ...alaCarte("lighting"), mode: null }, ["lamps"], noMode],
          [alaCarte("lighting"), [], noVendor],
          [packageDriven({ lighting: null, sound: null }), ["lamps"], noPackage("Lighting")],
          [packageDriven({ lighting: "gold", sound: null }), ["lamps"], noPackage("Sound")],
        ] satisfies Array<[ServiceConfigurationInput, string[], string]>) {
          const id = await createEvent(from, { configuration, vendorIds });
          const before = await readEvent(id);

          assertIncomplete(await change(accessToken, id, confirmedId), error);
          assert.deepEqual(await readEvent(id), before, error);
        }

        for (const [configuration, vendorIds] of [
          [alaCarte("lighting", "sound"), ["lamps"]],
          [packageDriven({ lighting: "gold", sound: "basic" }), []],
        ] satisfies Array<[ServiceConfigurationInput, string[]]>) {
          const id = await createEvent(from, { configuration, vendorIds });

          assertSaved(await change(accessToken, id, confirmedId), String(configuration.mode));
          assert.equal((await readEvent(id)).eventStatusId, confirmedId);
        }
      });
    }

    it(`needs no services for the other moves by ${title}`, async () => {
      const accessToken = await setUp();

      for (const [from, to] of [
        ["PURSUIT", "CLOSED_LOST"],
        ["CONFIRMED", "CANCELLED"],
        ["CONFIRMED", "CLOSED"],
      ] as const) {
        const id = await createEvent(from);

        assertSaved(await change(accessToken, id, await createStatus(to)), `${from} to ${to}`);
      }
    });

    it(`says that a status can't follow before it asks for services, by ${title}`, async () => {
      const accessToken = await setUp();
      const response = await change(accessToken, await createEvent("CLOSED_LOST"), await createStatus("CONFIRMED"));

      assert.deepEqual(
        [response.status, response.body],
        [409, { error: "An event can't move from Closed-Lost to Confirmed." }],
      );
    });

    it(`leaves an event editable that was booked without services, by ${title}`, async () => {
      const accessToken = await setUp();
      const id = await createEvent("CONFIRMED");

      assertSaved(await change(accessToken, id, (await readEvent(id)).eventStatusId));
    });
  }

  it("looks at the vendors that the same request leaves on the event", async () => {
    const accessToken = await setUp();
    const eventStatusId = await createStatus("CONFIRMED");
    const withVendor = await createEvent("PURSUIT", { configuration: alaCarte("lighting"), vendorIds: ["lamps"] });
    const withoutVendor = await createEvent("PURSUIT", { configuration: alaCarte("lighting") });
    const before = await readEvent(withVendor);

    assertIncomplete(await put(accessToken, withVendor, { eventStatusId, serviceProviderIds: [] }), noVendor);
    assert.deepEqual(await readEvent(withVendor), before);

    assertSaved(await put(accessToken, withoutVendor, { eventStatusId, serviceProviderIds: ["lamps"] }));
    assert.equal((await readEvent(withoutVendor)).eventStatusId, eventStatusId);
    assert.deepEqual(await readVendorIds(withoutVendor), ["lamps"]);
  });

  it("works for an event that the test helper made ready", async () => {
    const accessToken = await setUp();
    const id = await createEvent("PURSUIT");
    await bookable(id);

    assertSaved(await patchStatus(accessToken, id, await createStatus("CONFIRMED")));
  });
});

describe("a booked event", () => {
  it("can't lose the last vendor that makes its services complete, unless it leaves Confirmed", async () => {
    const accessToken = await setUp();
    const id = await createEvent("CONFIRMED", { configuration: alaCarte("lighting"), vendorIds: ["lamps", "speakers"] });

    assertSaved(await put(accessToken, id, { customerName: "Ananya Rao", serviceProviderIds: ["lamps"] }));
    const before = await readEvent(id);

    const { eventStatusId } = before;
    assertIncomplete(await put(accessToken, id, { serviceProviderIds: [] }), noVendor);
    assertIncomplete(await put(accessToken, id, { eventStatusId, serviceProviderIds: [] }), noVendor);
    assert.deepEqual(await readEvent(id), before);

    assertSaved(
      await put(accessToken, id, { eventStatusId: await createStatus("CANCELLED"), serviceProviderIds: [] }),
    );
    assert.deepEqual(await readVendorIds(id), []);
  });

  it("can lose its last vendor when it is Package Driven, or was incomplete before", async () => {
    const accessToken = await setUp();

    for (const configuration of [
      packageDriven({ lighting: "gold" }),
      packageDriven({ lighting: null }),
      { ...alaCarte("lighting"), mode: null },
      none,
    ]) {
      const id = await createEvent("CONFIRMED", { configuration, vendorIds: ["lamps"] });

      assertSaved(await put(accessToken, id, { serviceProviderIds: [] }), JSON.stringify(configuration));
      assert.deepEqual(await readVendorIds(id), []);
    }
  });
});

describe("a package that an event uses", () => {
  const gold = {
    name: "Gold",
    serviceCategoryId: "lighting",
    serviceGradeId: "a",
    vendorPrice: "100.00",
    customerPrice: "150.50",
    comments: null,
  };
  const savePackage = (accessToken: string, body: object) =>
    send("put", "/service-packages/gold", accessToken, body);

  it("can't move to another category or grade, but everything else can change", async () => {
    const accessToken = await setUp();
    await prisma.servicePackage.delete({ where: { id: "silver" } });
    const id = await createEvent("PURSUIT", { configuration: packageDriven({ lighting: "gold" }) });
    const before = await prisma.servicePackage.findUniqueOrThrow({ where: { id: "gold" } });

    for (const change of [{ serviceGradeId: "b" }, { serviceCategoryId: "sound", serviceGradeId: "b" }]) {
      const response = await savePackage(accessToken, { ...gold, name: "Renamed", ...change });

      assert.deepEqual([response.status, response.body], [409, { error: packageInUse }]);
      assert.deepEqual(await prisma.servicePackage.findUniqueOrThrow({ where: { id: "gold" } }), before);
    }

    assertSaved(await savePackage(accessToken, { ...gold, name: "Gold plus", vendorPrice: "1", comments: "New" }));
    assertSaved(await send("patch", "/service-packages/gold", accessToken, { enabled: false }));

    await configure(id, none);
    assertSaved(await savePackage(accessToken, { ...gold, serviceGradeId: "b" }));
  });

  it("can't move while the event that chooses it is being saved", async () => {
    const accessToken = await setUp();
    const id = await createEvent("PURSUIT");
    let pending: ReturnType<typeof savePackage> | undefined;

    await prisma.$transaction(async (tx) => {
      await saveServiceConfiguration(tx, id, packageDriven({ lighting: "gold" }));
      pending = savePackage(accessToken, { ...gold, serviceCategoryId: "sound", serviceGradeId: "b" });
      // supertest sends a request only when something waits for it.
      void pending.then(() => undefined);
      await waitForBlockedStatement('SELECT "serviceCategoryId", "serviceGradeId" FROM "ServicePackage"');
    });

    const response = await pending!;
    assert.deepEqual([response.status, response.body], [409, { error: packageInUse }]);
  });
});
