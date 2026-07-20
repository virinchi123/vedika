import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { prisma } from "../src/lib/prisma.js";
import {
  api,
  registerAndAuthenticate,
  setupIntegrationTestLifecycle,
  waitForBlockedByBackendPid,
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

  it("updates a service provider with a full replacement payload", async () => {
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
        expectedUpdatedAt: existingServiceProvider.updatedAt.toISOString(),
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

  it("serializes a generic provider update against a bulk commission update", async () => {
    const accessToken = await registerAndAuthenticate();
    const provider = await prisma.serviceProvider.create({
      data: {
        name: `Concurrent provider ${crypto.randomUUID()}`,
        commissionRate: 10,
      },
    });
    const expectedUpdatedAt = provider.updatedAt.toISOString();

    const responses = await Promise.all([
      api.put(`/service-providers/${provider.id}`)
        .set("Authorization", `Bearer ${accessToken}`)
        .send({
          name: `${provider.name} renamed`,
          phoneNumber: null,
          email: null,
          commissionRate: 11,
          expectedUpdatedAt,
        }),
      api.put("/service-providers/commission-rates")
        .set("Authorization", `Bearer ${accessToken}`)
        .send({
          rates: [{
            serviceProviderId: provider.id,
            commissionRate: 25,
            expectedUpdatedAt,
          }],
        }),
    ]);

    assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
    assert.ok(
      [
        "Commission rates changed. Reload and retry.",
        "Service provider changed. Reload and retry.",
      ].includes(responses.find(response => response.status === 409)?.body.error),
    );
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

  it("requires name on full replacement updates", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingServiceProvider = await prisma.serviceProvider.create({
      data: {
        name: "Acme Services",
        commissionRate: 10,
      },
    });

    const response = await api
      .put(`/service-providers/${existingServiceProvider.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        email: "new@example.com",
        commissionRate: 20,
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "name must be a string.");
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
      "Cannot delete service provider while services or followups reference it.",
    );

    const serviceProvider = await prisma.serviceProvider.findUnique({
      where: {
        id: existingServiceProvider.id,
      },
    });

    assert.ok(serviceProvider);
  });

  it("rejects deleting a service provider when followups reference it", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingServiceProvider = await prisma.serviceProvider.create({
      data: {
        name: `Followup Provider ${crypto.randomUUID()}`,
        commissionRate: 10,
      },
    });
    await prisma.followup.create({
      data: {
        dueDate: new Date("2026-04-20T10:00:00.000Z"),
        type: "SERVICE",
        serviceProviderId: existingServiceProvider.id,
      },
    });

    const response = await api
      .delete(`/service-providers/${existingServiceProvider.id}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 409);
    assert.equal(
      response.body.error,
      "Cannot delete service provider while services or followups reference it.",
    );
    assert.ok(
      await prisma.serviceProvider.findUnique({
        where: { id: existingServiceProvider.id },
      }),
    );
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

  it("rejects missing commissionRate on update", async () => {
    const accessToken = await registerAndAuthenticate();
    const existingServiceProvider = await prisma.serviceProvider.create({
      data: {
        name: "Acme Services",
        commissionRate: 10,
      },
    });

    const response = await api
      .put(`/service-providers/${existingServiceProvider.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        name: "Updated Services",
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "commissionRate must be a number.");
  });

  it("requires expectedUpdatedAt on generic provider updates", async () => {
    const accessToken = await registerAndAuthenticate();
    const existing = await prisma.serviceProvider.create({
      data: { name: "Acme Services", commissionRate: 10 },
    });
    const response = await api.put(`/service-providers/${existing.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        name: "Updated Services",
        phoneNumber: null,
        email: null,
        commissionRate: 20,
      });
    assert.equal(response.status, 400);
    assert.equal(response.body.error, "expectedUpdatedAt must be a string.");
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

  it("updates multiple commission rates atomically", async () => {
    const accessToken = await registerAndAuthenticate();
    const first = await createServiceProviderRecord(
      `Bulk One ${crypto.randomUUID()}`,
      "2026-05-01T10:00:00.000Z",
      10,
    );
    const second = await createServiceProviderRecord(
      `Bulk Two ${crypto.randomUUID()}`,
      "2026-05-02T10:00:00.000Z",
      20,
    );

    const response = await api
      .put("/service-providers/commission-rates")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        rates: [
          {
            serviceProviderId: first.id,
            commissionRate: 12.5,
            expectedUpdatedAt: first.updatedAt.toISOString(),
          },
          {
            serviceProviderId: second.id,
            commissionRate: 27.25,
            expectedUpdatedAt: second.updatedAt.toISOString(),
          },
        ],
      });

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.serviceProviders.map((provider: { commissionRate: number }) => provider.commissionRate),
      [12.5, 27.25],
    );
    assert.ok(
      new Date(response.body.serviceProviders[0].updatedAt).getTime() > first.updatedAt.getTime(),
    );
    assert.ok(
      new Date(response.body.serviceProviders[1].updatedAt).getTime() > second.updatedAt.getTime(),
    );
    const stored = await prisma.serviceProvider.findMany({
      where: { id: { in: [first.id, second.id] } },
      orderBy: { id: "asc" },
    });
    const byId = new Map(stored.map((provider) => [provider.id, provider.commissionRate]));
    assert.equal(byId.get(first.id), 12.5);
    assert.equal(byId.get(second.id), 27.25);
  });

  it("allows only one of two concurrent writes from the same observed versions", async () => {
    const accessToken = await registerAndAuthenticate();
    const first = await createServiceProviderRecord(
      `Concurrent One ${crypto.randomUUID()}`,
      "2026-05-04T10:00:00.000Z",
      1,
    );
    const second = await createServiceProviderRecord(
      `Concurrent Two ${crypto.randomUUID()}`,
      "2026-05-05T10:00:00.000Z",
      2,
    );
    const firstBatch = [
      {
        serviceProviderId: first.id,
        commissionRate: 11,
        expectedUpdatedAt: first.updatedAt.toISOString(),
      },
      {
        serviceProviderId: second.id,
        commissionRate: 12,
        expectedUpdatedAt: second.updatedAt.toISOString(),
      },
    ];
    const secondBatch = [
      {
        serviceProviderId: second.id,
        commissionRate: 22,
        expectedUpdatedAt: second.updatedAt.toISOString(),
      },
      {
        serviceProviderId: first.id,
        commissionRate: 21,
        expectedUpdatedAt: first.updatedAt.toISOString(),
      },
    ];

    const responses = await Promise.all([
      api.put("/service-providers/commission-rates")
        .set("Authorization", `Bearer ${accessToken}`)
        .send({ rates: firstBatch }),
      api.put("/service-providers/commission-rates")
        .set("Authorization", `Bearer ${accessToken}`)
        .send({ rates: secondBatch }),
    ]);

    assert.deepEqual(
      responses.map((response) => response.status).sort(),
      [200, 409],
    );
    const staleResponse = responses.find((response) => response.status === 409);
    assert.equal(staleResponse?.body.error, "Commission rates changed. Reload and retry.");
    const stored = await prisma.serviceProvider.findMany({
      where: { id: { in: [first.id, second.id] } },
    });
    const finalRates = new Map(stored.map((provider) => [provider.id, provider.commissionRate]));
    assert.ok(
      (finalRates.get(first.id) === 11 && finalRates.get(second.id) === 12) ||
      (finalRates.get(first.id) === 21 && finalRates.get(second.id) === 22),
    );
  });

  it("rejects a stale item without changing any provider in the batch", async () => {
    const accessToken = await registerAndAuthenticate();
    const first = await createServiceProviderRecord(
      `Stale One ${crypto.randomUUID()}`,
      "2026-05-07T10:00:00.000Z",
      7,
    );
    const second = await createServiceProviderRecord(
      `Stale Two ${crypto.randomUUID()}`,
      "2026-05-08T10:00:00.000Z",
      8,
    );
    await prisma.serviceProvider.update({
      where: { id: second.id },
      data: {
        commissionRate: 18,
        updatedAt: new Date(second.updatedAt.getTime() + 1_000),
      },
    });

    const response = await api
      .put("/service-providers/commission-rates")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        rates: [
          {
            serviceProviderId: first.id,
            commissionRate: 17,
            expectedUpdatedAt: first.updatedAt.toISOString(),
          },
          {
            serviceProviderId: second.id,
            commissionRate: 28,
            expectedUpdatedAt: second.updatedAt.toISOString(),
          },
        ],
      });

    assert.equal(response.status, 409);
    assert.equal(response.body.error, "Commission rates changed. Reload and retry.");
    const stored = await prisma.serviceProvider.findMany({
      where: { id: { in: [first.id, second.id] } },
    });
    const byId = new Map(stored.map((provider) => [provider.id, provider.commissionRate]));
    assert.equal(byId.get(first.id), 7);
    assert.equal(byId.get(second.id), 18);
  });

  it("requires a valid expectedUpdatedAt for every commission-rate item", async () => {
    const accessToken = await registerAndAuthenticate();
    const provider = await createServiceProviderRecord(
      `Version Required ${crypto.randomUUID()}`,
      "2026-05-09T10:00:00.000Z",
      9,
    );

    const missing = await api
      .put("/service-providers/commission-rates")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ rates: [{ serviceProviderId: provider.id, commissionRate: 19 }] });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error, "expectedUpdatedAt must be a string.");

    const invalid = await api
      .put("/service-providers/commission-rates")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        rates: [{
          serviceProviderId: provider.id,
          commissionRate: 19,
          expectedUpdatedAt: "not-a-date",
        }],
      });
    assert.equal(invalid.status, 400);
    assert.equal(
      invalid.body.error,
      "expectedUpdatedAt must be a valid ISO-8601 datetime string.",
    );
  });

  it("advances provider versions after a bulk update waits on row locks", async () => {
    const accessToken = await registerAndAuthenticate();
    const provider = await createServiceProviderRecord(
      `Delayed Bulk ${crypto.randomUUID()}`,
      "2026-05-06T10:00:00.000Z",
      10,
    );
    let responsePromise!: Promise<{
      status: number;
      body: { serviceProviders: Array<{ updatedAt: string }> };
    }>;

    await prisma.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
        SELECT pg_backend_pid()::int AS "pid"
      `;
      assert.notEqual(pid, undefined);
      await tx.$queryRaw`
        SELECT "id" FROM "ServiceProvider"
        WHERE "id" = ${provider.id}
        FOR UPDATE
      `;

      responsePromise = api
        .put("/service-providers/commission-rates")
        .set("Authorization", `Bearer ${accessToken}`)
        .send({
          rates: [{
            serviceProviderId: provider.id,
            commissionRate: 37.5,
            expectedUpdatedAt: provider.updatedAt.toISOString(),
          }],
        })
        .then((response) => response);
      await waitForBlockedByBackendPid(pid!);
    });

    const response = await responsePromise;
    assert.equal(response.status, 200);
    assert.ok(
      new Date(response.body.serviceProviders[0]!.updatedAt).getTime() >
        provider.updatedAt.getTime(),
      "the bulk write must produce a version newer than the row it acquired after waiting",
    );
    const stored = await prisma.serviceProvider.findUniqueOrThrow({
      where: { id: provider.id },
    });
    assert.equal(stored.commissionRate, 37.5);
    assert.ok(stored.updatedAt.getTime() > provider.updatedAt.getTime());
  });

  it("does not partially update commission rates when one provider is missing", async () => {
    const accessToken = await registerAndAuthenticate();
    const existing = await createServiceProviderRecord(
      `Bulk Existing ${crypto.randomUUID()}`,
      "2026-05-03T10:00:00.000Z",
      18,
    );

    const response = await api
      .put("/service-providers/commission-rates")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        rates: [
          {
            serviceProviderId: existing.id,
            commissionRate: 44,
            expectedUpdatedAt: existing.updatedAt.toISOString(),
          },
          {
            serviceProviderId: crypto.randomUUID(),
            commissionRate: 55,
            expectedUpdatedAt: existing.updatedAt.toISOString(),
          },
        ],
      });

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "One or more service providers were not found.");
    const unchanged = await prisma.serviceProvider.findUniqueOrThrow({
      where: { id: existing.id },
    });
    assert.equal(unchanged.commissionRate, 18);
  });
});
