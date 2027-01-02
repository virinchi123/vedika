import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { prisma } from "../src/lib/prisma.js";
import {
  api,
  registerAndAuthenticate,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";

const createServiceProviderRecord = async (
  name: string,
  createdAt: string,
  commissionRate = 15,
) => {
  return prisma.serviceProvider.create({
    data: {
      name,
      commissionRate,
      createdAt: new Date(createdAt),
    },
  });
};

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

  return {
    eventStatus,
    eventType,
  };
};

setupIntegrationTestLifecycle();

describe("service provider routes", () => {
  it("lists service providers with cursor pagination", async () => {
    const accessToken = await registerAndAuthenticate();
    await createServiceProviderRecord("Oldest Services", "2026-04-10T10:00:00.000Z");
    await createServiceProviderRecord("Middle Services", "2026-04-11T10:00:00.000Z");
    const newestServiceProvider = await createServiceProviderRecord("Newest Services", "2026-04-12T10:00:00.000Z");

    const response = await api
      .get("/service-providers")
      .query({
        limit: "2",
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.serviceProviders.map((serviceProvider: { name: string }) => serviceProvider.name),
      ["Newest Services", "Middle Services"],
    );
    assert.equal(response.body.pageInfo.limit, 2);
    assert.equal(response.body.pageInfo.hasNextPage, true);
    assert.ok(typeof response.body.pageInfo.nextCursor === "string");
    assert.equal(response.body.serviceProviders[0].id, newestServiceProvider.id);
  });

  it("lists the next page when a cursor is provided", async () => {
    const accessToken = await registerAndAuthenticate();
    await createServiceProviderRecord("Oldest Services", "2026-04-10T10:00:00.000Z");
    await createServiceProviderRecord("Middle Services", "2026-04-11T10:00:00.000Z");
    await createServiceProviderRecord("Newest Services", "2026-04-12T10:00:00.000Z");

    const firstPageResponse = await api
      .get("/service-providers")
      .query({
        limit: "1",
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(firstPageResponse.status, 200);
    assert.ok(typeof firstPageResponse.body.pageInfo.nextCursor === "string");

    const response = await api
      .get("/service-providers")
      .query({
        limit: "1",
        cursor: firstPageResponse.body.pageInfo.nextCursor,
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.serviceProviders.map((serviceProvider: { name: string }) => serviceProvider.name),
      ["Middle Services"],
    );
    assert.equal(response.body.pageInfo.limit, 1);
    assert.equal(response.body.pageInfo.hasNextPage, true);
    assert.ok(typeof response.body.pageInfo.nextCursor === "string");
  });

  it("rejects unauthenticated list requests", async () => {
    const response = await api.get("/service-providers");

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid or missing access token.");
  });

  it("rejects invalid pagination params", async () => {
    const accessToken = await registerAndAuthenticate();

    const invalidLimitResponse = await api
      .get("/service-providers")
      .query({
        limit: "0",
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(invalidLimitResponse.status, 400);
    assert.equal(invalidLimitResponse.body.error, "limit must be a positive integer.");

    const invalidCursorResponse = await api
      .get("/service-providers")
      .query({
        cursor: "not-a-valid-cursor",
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(invalidCursorResponse.status, 400);
    assert.equal(invalidCursorResponse.body.error, "cursor must be a valid cursor.");
  });

  it("creates a service provider for an authenticated request", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/service-providers")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        name: "Acme Services",
        phoneNumber: " +91 98765 43210 ",
        email: " CONTACT@ACME.COM ",
        commissionRate: 12.5,
      });

    assert.equal(response.status, 201);
    assert.equal(response.body.serviceProvider.name, "Acme Services");
    assert.equal(response.body.serviceProvider.phoneNumber, "+91 98765 43210");
    assert.equal(response.body.serviceProvider.email, "contact@acme.com");
    assert.equal(response.body.serviceProvider.commissionRate, 12.5);

    const serviceProvider = await prisma.serviceProvider.findUnique({
      where: {
        id: response.body.serviceProvider.id,
      },
    });

    assert.ok(serviceProvider);
    assert.equal(serviceProvider.name, "Acme Services");
    assert.equal(serviceProvider.commissionRate, 12.5);
  });

  it("rejects unauthenticated create requests", async () => {
    const response = await api.post("/service-providers").send({
      name: "Acme Services",
      commissionRate: 10,
    });

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid or missing access token.");
  });

  it("updates a service provider with a request that has every field", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingServiceProvider = await prisma.serviceProvider.create({
      data: {
        name: "Acme Services",
        phoneNumber: "1111111111",
        email: "old@example.com",
        commissionRate: 10,
      },
    });

    const response = await api
      .put(`/service-providers/${existingServiceProvider.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        name: "Updated Services",
        phoneNumber: "",
        email: "new@example.com",
        commissionRate: 17.5,
      });

    assert.equal(response.status, 200);
    assert.equal(response.body.serviceProvider.name, "Updated Services");
    assert.equal(response.body.serviceProvider.phoneNumber, null);
    assert.equal(response.body.serviceProvider.email, "new@example.com");
    assert.equal(response.body.serviceProvider.commissionRate, 17.5);

    const updatedServiceProvider = await prisma.serviceProvider.findUnique({
      where: {
        id: existingServiceProvider.id,
      },
    });

    assert.ok(updatedServiceProvider);
    assert.equal(updatedServiceProvider.name, "Updated Services");
    assert.equal(updatedServiceProvider.phoneNumber, null);
    assert.equal(updatedServiceProvider.email, "new@example.com");
    assert.equal(updatedServiceProvider.commissionRate, 17.5);
  });

  it("rejects duplicate names", async () => {
    const accessToken = await registerAndAuthenticate();
    await prisma.serviceProvider.create({
      data: {
        name: "Acme Services",
        commissionRate: 10,
      },
    });

    const response = await api
      .post("/service-providers")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        name: "Acme Services",
        email: "different@example.com",
        commissionRate: 20,
      });

    assert.equal(response.status, 409);
    assert.equal(response.body.error, "A service provider with that name already exists.");
  });

  it("rejects duplicate emails", async () => {
    const accessToken = await registerAndAuthenticate();
    await prisma.serviceProvider.create({
      data: {
        name: "Acme Services",
        email: "contact@example.com",
        commissionRate: 10,
      },
    });

    const response = await api
      .post("/service-providers")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        name: "Updated Services",
        email: "contact@example.com",
        commissionRate: 20,
      });

    assert.equal(response.status, 409);
    assert.equal(response.body.error, "A service provider with that email already exists.");
  });

  it("refuses control characters in the text of a provider, except tabs and line breaks", async () => {
    const accessToken = await registerAndAuthenticate();
    const valid = { name: "Acme\tServices\nChennai", phoneNumber: "98765", email: "a@example.com", commissionRate: 10 };
    const created = await api.post("/service-providers").set("Authorization", `Bearer ${accessToken}`).send(valid);
    assert.equal(created.status, 201);
    assert.equal(created.body.serviceProvider.name, valid.name);

    for (const [field, value] of [
      ["name", "Acme\0"],
      ["phoneNumber", "98\u000076"],
      ["email", "a\0@example.com"],
    ] as const) {
      for (const response of [
        await api.post("/service-providers").set("Authorization", `Bearer ${accessToken}`).send({ ...valid, [field]: value }),
        await api
          .put(`/service-providers/${created.body.serviceProvider.id}`)
          .set("Authorization", `Bearer ${accessToken}`)
          .send({ ...valid, [field]: value }),
      ]) {
        assert.equal(response.status, 400);
        assert.deepEqual(response.body, { error: `${field} must not contain control characters.` });
      }
    }
  });

  it("deletes a service provider by id", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingServiceProvider = await prisma.serviceProvider.create({
      data: {
        name: "Acme Services",
        commissionRate: 10,
      },
    });

    const response = await api
      .delete(`/service-providers/${existingServiceProvider.id}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 204);

    const serviceProvider = await prisma.serviceProvider.findUnique({
      where: {
        id: existingServiceProvider.id,
      },
    });

    assert.equal(serviceProvider, null);
  });

  it("rejects deleting a service provider when services reference it", async () => {
    const accessToken = await registerAndAuthenticate();
    const references = await createReferences();
    const existingServiceProvider = await prisma.serviceProvider.create({
      data: {
        name: "Acme Services",
        commissionRate: 10,
      },
    });
    const eventBooking = await prisma.eventBooking.create({
      data: {
        mode: "PHONE_IN",
        eventStatusId: references.eventStatus.id,
        eventTypeId: references.eventType.id,
        bookingStart: new Date("2026-04-20T10:00:00.000Z"),
        bookingEnd: new Date("2026-04-20T12:00:00.000Z"),
        customerName: "Priya Sharma",
        phoneNumber1: "9876543210",
        serviceProviders: {
          connect: [{ id: existingServiceProvider.id }],
        },
      },
    });
    await prisma.service.create({
      data: {
        serviceProviderId: existingServiceProvider.id,
        eventBookingId: eventBooking.id,
      },
    });

    const response = await api
      .delete(`/service-providers/${existingServiceProvider.id}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 409);
    assert.equal(
      response.body.error,
      "Cannot delete service provider while services reference it.",
    );

    const serviceProvider = await prisma.serviceProvider.findUnique({
      where: {
        id: existingServiceProvider.id,
      },
    });

    assert.ok(serviceProvider);
  });

  it("includes commissionRate in list responses", async () => {
    const accessToken = await registerAndAuthenticate();
    await createServiceProviderRecord("Oldest Services", "2026-04-10T10:00:00.000Z", 5);
    const newestServiceProvider = await createServiceProviderRecord(
      "Newest Services",
      "2026-04-12T10:00:00.000Z",
      22.5,
    );

    const response = await api
      .get("/service-providers")
      .query({
        limit: "2",
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.equal(response.body.serviceProviders[0].id, newestServiceProvider.id);
    assert.equal(response.body.serviceProviders[0].commissionRate, 22.5);
  });

  it("rejects missing commissionRate on create", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/service-providers")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        name: "Acme Services",
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "commissionRate must be a number.");
  });

  it("rejects non-numeric commissionRate values", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/service-providers")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        name: "Acme Services",
        commissionRate: "15",
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "commissionRate must be a number.");
  });

  it("rejects commissionRate values below 0", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/service-providers")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        name: "Acme Services",
        commissionRate: -1,
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "commissionRate must be between 0 and 100.");
  });

  it("rejects commissionRate values above 100", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/service-providers")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        name: "Acme Services",
        commissionRate: 101,
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "commissionRate must be between 0 and 100.");
  });
});

describe("PUT /service-providers/:id", () => {
  const stored = { name: "Acme Services", phoneNumber: "1111111111", email: "acme@example.com", commissionRate: 10 };

  const setUp = async () => {
    await prisma.serviceCategory.createMany({
      data: ["lighting", "sound", "tent"].map((id) => ({ id, name: id })),
    });
    const { id } = await prisma.serviceProvider.create({
      data: { ...stored, serviceCategories: { create: [{ serviceCategoryId: "lighting" }] } },
    });
    const authorization = `Bearer ${await registerAndAuthenticate()}`;

    return {
      update: async (body: object) => api.put(`/service-providers/${id}`).set("Authorization", authorization).send(body),
      read: async () => {
        const { name, phoneNumber, email, commissionRate, serviceCategories } =
          await prisma.serviceProvider.findUniqueOrThrow({ where: { id }, include: { serviceCategories: true } });

        return {
          name,
          phoneNumber,
          email,
          commissionRate,
          serviceCategoryIds: serviceCategories.map(({ serviceCategoryId }) => serviceCategoryId).sort(),
        };
      },
      // Holds the provider until both requests are waiting, the first one in front.
      updateTogether: async (first: object, second: object) => {
        const send = (body: object) =>
          api.put(`/service-providers/${id}`).set("Authorization", authorization).send(body).then((response) => response);
        const responses: Array<ReturnType<typeof send>> = [];

        await prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM "ServiceProvider" WHERE "id" = ${id} FOR UPDATE`;

          for (const body of [first, second]) {
            responses.push(send(body));
            await waitForBlockedStatement('UPDATE "public"."ServiceProvider"', responses.length);
          }
        });

        return Promise.all(responses);
      },
    };
  };

  it("changes the fields that are sent, and keeps those that are left out", async () => {
    const { update, read } = await setUp();
    let expected: object = { ...stored, serviceCategoryIds: ["lighting"] };

    for (const changes of [
      {},
      { name: "Acme Decorators" },
      { phoneNumber: "2222222222" },
      { email: "new@example.com" },
      { commissionRate: 0 },
      { serviceCategoryIds: ["sound"] },
      { phoneNumber: null },
      { email: null },
    ]) {
      const response = await update(changes);
      expected = { ...expected, ...changes };

      assert.equal(response.status, 200, response.text);
      assert.deepEqual(await read(), expected);
    }
  });

  it("refuses null for a required field", async () => {
    const { update, read } = await setUp();
    const before = await read();

    for (const [field, error] of [
      ["name", "name must be a string."],
      ["commissionRate", "commissionRate must be a number."],
    ] as const) {
      const response = await update({ phoneNumber: "3333333333", [field]: null });

      assert.deepEqual([response.status, response.body], [400, { error }]);
      assert.deepEqual(await read(), before);
    }
  });

  it("keeps both changes when two people change different fields at the same time", async () => {
    const { updateTogether, read } = await setUp();

    const responses = await updateTogether({ name: "Acme Decorators" }, { serviceCategoryIds: ["lighting", "sound"] });

    assert.deepEqual(responses.map(({ status }) => status), [200, 200]);
    assert.deepEqual(await read(), {
      ...stored,
      name: "Acme Decorators",
      serviceCategoryIds: ["lighting", "sound"],
    });
  });

  it("leaves the categories of the later request when two people replace them at the same time", async () => {
    const { updateTogether, read } = await setUp();

    const responses = await updateTogether(
      { serviceCategoryIds: ["lighting", "sound"] },
      { serviceCategoryIds: ["lighting", "tent"] },
    );

    assert.deepEqual(responses.map(({ status }) => status), [200, 200]);
    assert.deepEqual((await read()).serviceCategoryIds, ["lighting", "tent"]);
  });
});

describe("the categories of a service provider", () => {
  // Their ids are the names in small letters.
  const createCategories = (...names: string[]) =>
    prisma.serviceCategory.createMany({ data: names.map((name) => ({ id: name.toLowerCase(), name })) });

  const setCategoryEnabled = (id: string, enabled: boolean) =>
    prisma.serviceCategory.update({ where: { id }, data: { enabled } });

  const acme = { name: "Acme Services", commissionRate: 10 };

  const setUp = async () => {
    await createCategories("Lighting", "Sound", "Tent");
    const authorization = `Bearer ${await registerAndAuthenticate()}`;

    return {
      create: (serviceCategoryIds?: unknown) =>
        api.post("/service-providers").set("Authorization", authorization).send({ ...acme, serviceCategoryIds }),
      update: (id: string, changes: { name?: string; serviceCategoryIds?: unknown }) =>
        api.put(`/service-providers/${id}`).set("Authorization", authorization).send({ ...acme, ...changes }),
      remove: (id: string) => api.delete(`/service-providers/${id}`).set("Authorization", authorization),
      list: async (): Promise<Array<{ id: string; name: string; serviceCategoryIds: string[] }>> =>
        (await api.get("/service-providers").set("Authorization", authorization)).body.serviceProviders,
    };
  };

  it("are saved with it, each once, and returned with it", async () => {
    const { create, list } = await setUp();

    const response = await create(["tent", "lighting", "tent"]);

    assert.equal(response.status, 201, response.text);
    assert.deepEqual(response.body.serviceProvider.serviceCategoryIds, ["lighting", "tent"]);
    assert.deepEqual(await list(), [response.body.serviceProvider]);
  });

  it("are none when a request that doesn't know them adds the provider", async () => {
    const { create } = await setUp();

    assert.deepEqual((await create()).body.serviceProvider.serviceCategoryIds, []);
  });

  it("stay when they are left out, and are otherwise replaced", async () => {
    const { create, update, list } = await setUp();
    const { id } = (await create(["lighting", "sound"])).body.serviceProvider;

    for (const [changes, expected] of [
      [{ name: "Renamed" }, ["lighting", "sound"]],
      [{ serviceCategoryIds: ["tent", "sound"] }, ["sound", "tent"]],
      [{ serviceCategoryIds: [] }, []],
    ] as const) {
      const response = await update(id, changes);

      assert.equal(response.status, 200, response.text);
      assert.deepEqual(response.body.serviceProvider.serviceCategoryIds, expected);
      assert.deepEqual(await list(), [response.body.serviceProvider]);
    }
  });

  it("save nothing when one of them can't be given", async () => {
    const { create, update, list } = await setUp();
    const { id } = (await create(["lighting"])).body.serviceProvider;
    const before = await list();
    await setCategoryEnabled("tent", false);

    for (const [serviceCategoryIds, status, error] of [
      [["sound", "missing"], 404, "Service category not found."],
      [["sound", "tent"], 409, "The service category Tent is disabled. Choose another."],
      ["sound", 400, "serviceCategoryIds must be an array."],
      [null, 400, "serviceCategoryIds must be an array."],
      [[" "], 400, "serviceCategoryIds[0] is required."],
    ] as const) {
      for (const response of [
        await update(id, { name: "Renamed", serviceCategoryIds }),
        await api
          .post("/service-providers")
          .set("Authorization", `Bearer ${await registerAndAuthenticate()}`)
          .send({ name: "Another", commissionRate: 10, serviceCategoryIds }),
      ]) {
        assert.deepEqual([response.status, response.body.error], [status, error]);
        assert.deepEqual(await list(), before);
      }
    }
  });

  it("can keep one that is disabled, but not get it back", async () => {
    const { create, update } = await setUp();
    const { id } = (await create(["lighting"])).body.serviceProvider;
    await setCategoryEnabled("lighting", false);

    const kept = await update(id, { serviceCategoryIds: ["lighting", "sound"] });
    assert.deepEqual(kept.body.serviceProvider?.serviceCategoryIds, ["lighting", "sound"], kept.text);

    assert.equal((await update(id, { serviceCategoryIds: ["sound"] })).status, 200);

    const refused = await update(id, { serviceCategoryIds: ["lighting", "sound"] });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, "The service category Lighting is disabled. Choose another.");
  });

  it("wait for one that is being disabled, and then refuse it", async () => {
    const { create, update, list } = await setUp();
    const { id } = (await create(["sound"])).body.serviceProvider;
    let response: Promise<{ status: number }> | undefined;

    await prisma.$transaction(async (tx) => {
      await tx.serviceCategory.update({ where: { id: "lighting" }, data: { enabled: false } });
      response = Promise.resolve(update(id, { serviceCategoryIds: ["lighting"] }));
      await waitForBlockedStatement('SELECT "id", "name", "enabled" FROM "ServiceCategory"');
    });

    assert.equal((await response)?.status, 409);
    assert.deepEqual((await list())[0]?.serviceCategoryIds, ["sound"]);
  });

  it("go with the provider, and can't be deleted before", async () => {
    const { create, remove, list } = await setUp();
    const { id } = (await create(["lighting"])).body.serviceProvider;

    await assert.rejects(prisma.serviceCategory.delete({ where: { id: "lighting" } }), { code: "P2003" });
    assert.equal((await remove(id)).status, 204);
    assert.deepEqual(await list(), []);
    await prisma.serviceCategory.delete({ where: { id: "lighting" } });
  });
});
