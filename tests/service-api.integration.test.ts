import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Response } from "supertest";

import { Prisma } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import { assertAnswer } from "./event-test-utils.js";
import {
  api,
  registerAndAuthenticate,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";

const serviceTableExists = await (async () => {
  const result = await prisma.$queryRaw<Array<{ exists: boolean }>>`
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.tables
      WHERE table_schema = current_schema()
        AND table_name = 'Service'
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
      commissionRate: 12,
    },
  });
  const eventBooking = await prisma.eventBooking.create({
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

  return {
    serviceProvider,
    eventBooking,
  };
};

type ServiceAmountOverrides = Partial<{
  contractedAmount: Prisma.Decimal | null;
  customerPaidAmount: Prisma.Decimal | null;
  grossCommission: Prisma.Decimal | null;
  deduction: Prisma.Decimal | null;
  commissionPaidAmount: Prisma.Decimal | null;
}>;

const createServiceRecord = async (overrides: ServiceAmountOverrides = {}) => {
  const references = await createReferences();

  const service = await prisma.service.create({
    data: {
      serviceProviderId: references.serviceProvider.id,
      eventBookingId: references.eventBooking.id,
      contractedAmount: new Prisma.Decimal("12000.00"),
      customerPaidAmount: new Prisma.Decimal("11800.00"),
      grossCommission: new Prisma.Decimal("1200.00"),
      deduction: new Prisma.Decimal("50.00"),
      commissionPaidAmount: new Prisma.Decimal("1150.00"),
      ...overrides,
    },
  });

  return {
    service,
    references,
  };
};

const assertServiceAmounts = (
  service: Record<string, unknown>,
  expected: {
    contractedAmount: string | null;
    customerPaidAmount: string | null;
    grossCommission: string | null;
    deduction: string | null;
    commissionPaidAmount: string | null;
  },
) => {
  assert.equal(service.contractedAmount, expected.contractedAmount);
  assert.equal(service.customerPaidAmount, expected.customerPaidAmount);
  assert.equal(service.grossCommission, expected.grossCommission);
  assert.equal(service.deduction, expected.deduction);
  assert.equal(service.commissionPaidAmount, expected.commissionPaidAmount);
};

const onlyEditableAmountsMessage =
  "Only contractedAmount, grossCommission, and deduction can be updated. The server works out what was paid.";

const lockEvent = 'SELECT "eventStatusId", "eventTypeId" FROM "EventBooking"';
const lockService = 'SELECT "customerPaidAmount", "commissionPaidAmount" FROM "Service"';
const serviceChanged = {
  error: "Someone else has changed these amounts. Check them and save again.",
  code: "SERVICE_CHANGED",
};

const patchService = async (accessToken: string, id: string, body: object): Promise<Response> =>
  api.patch(`/services/${id}`).set("Authorization", `Bearer ${accessToken}`).send(body);

const readServiceAndEvent = (id: string) =>
  prisma.service.findUniqueOrThrow({ where: { id }, include: { eventBooking: true } });

setupIntegrationTestLifecycle();

describe("service api routes", { skip: !serviceTableExists }, () => {
  it("gets a service by id", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const response = await api
      .get(`/services/${service.id}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.equal(response.body.service.id, service.id);
    assertServiceAmounts(response.body.service, {
      contractedAmount: "12000.00",
      customerPaidAmount: "11800.00",
      grossCommission: "1200.00",
      deduction: "50.00",
      commissionPaidAmount: "1150.00",
    });
    assert.equal("commissionAmount" in response.body.service, false);
  });

  it("returns not found when getting an unknown service", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .get(`/services/${crypto.randomUUID()}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Service not found.");
  });

  it("rejects unauthenticated get requests", async () => {
    const { service } = await createServiceRecord();

    const response = await api.get(`/services/${service.id}`);

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid or missing access token.");
  });

  for (const {
    fieldName,
    value,
    expected,
  } of [
    {
      fieldName: "contractedAmount",
      value: "15000.25",
      expected: {
        contractedAmount: "15000.25",
        customerPaidAmount: "11800.00",
        grossCommission: "1200.00",
        deduction: "50.00",
        commissionPaidAmount: "1150.00",
      },
    },
    {
      fieldName: "grossCommission",
      value: "1100.10",
      expected: {
        contractedAmount: "12000.00",
        customerPaidAmount: "11800.00",
        grossCommission: "1100.10",
        deduction: "50.00",
        commissionPaidAmount: "1150.00",
      },
    },
    {
      fieldName: "deduction",
      value: "75.25",
      expected: {
        contractedAmount: "12000.00",
        customerPaidAmount: "11800.00",
        grossCommission: "1200.00",
        deduction: "75.25",
        commissionPaidAmount: "1150.00",
      },
    },
  ] as const) {
    it(`updates only ${fieldName}`, async () => {
      const accessToken = await registerAndAuthenticate();
      const { service } = await createServiceRecord();

      const response = await api
        .patch(`/services/${service.id}`)
        .set("Authorization", `Bearer ${accessToken}`)
        .send({
          [fieldName]: value,
        });

      assert.equal(response.status, 200);
      assertServiceAmounts(response.body.service, expected);
    });
  }

  it("updates multiple financial fields together", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const response = await api
      .patch(`/services/${service.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        contractedAmount: "14000.00",
        grossCommission: "1000.50",
      });

    assert.equal(response.status, 200);
    assertServiceAmounts(response.body.service, {
      contractedAmount: "14000.00",
      customerPaidAmount: "11800.00",
      grossCommission: "1000.50",
      deduction: "50.00",
      commissionPaidAmount: "1150.00",
    });
  });

  it("clears one or more financial fields with null", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const firstResponse = await api
      .patch(`/services/${service.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        grossCommission: null,
      });

    assert.equal(firstResponse.status, 200);
    assertServiceAmounts(firstResponse.body.service, {
      contractedAmount: "12000.00",
      customerPaidAmount: "11800.00",
      grossCommission: null,
      deduction: "50.00",
      commissionPaidAmount: "1150.00",
    });

    const secondResponse = await api
      .patch(`/services/${service.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        contractedAmount: null,
        deduction: null,
      });

    assert.equal(secondResponse.status, 200);
    assertServiceAmounts(secondResponse.body.service, {
      contractedAmount: null,
      customerPaidAmount: "11800.00",
      grossCommission: null,
      deduction: null,
      commissionPaidAmount: "1150.00",
    });
  });

  it("preserves omitted fields on patch", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({
      contractedAmount: new Prisma.Decimal("10000.00"),
      customerPaidAmount: null,
      grossCommission: new Prisma.Decimal("900.00"),
      deduction: null,
      commissionPaidAmount: new Prisma.Decimal("850.00"),
    });

    const response = await api
      .patch(`/services/${service.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        contractedAmount: "11000.00",
      });

    assert.equal(response.status, 200);
    assertServiceAmounts(response.body.service, {
      contractedAmount: "11000.00",
      customerPaidAmount: null,
      grossCommission: "900.00",
      deduction: null,
      commissionPaidAmount: "850.00",
    });
  });

  for (const fieldName of ["customerPaidAmount", "commissionPaidAmount"] as const) {
    for (const [description, body] of [
      ["alone", { [fieldName]: "100.00" }],
      ["as null", { [fieldName]: null }],
      ["together with contractedAmount", { contractedAmount: "13000.00", [fieldName]: "100.00" }],
    ] as const) {
      it(`refuses a typed paid total: ${fieldName} ${description}`, async () => {
        const accessToken = await registerAndAuthenticate();
        const { service } = await createServiceRecord();

        const response = await api
          .patch(`/services/${service.id}`)
          .set("Authorization", `Bearer ${accessToken}`)
          .send(body);

        assert.equal(response.status, 400);
        assert.equal(response.body.error, onlyEditableAmountsMessage);
        assert.deepEqual(await prisma.service.findUniqueOrThrow({ where: { id: service.id } }), service);
      });
    }
  }

  it("keeps the totals that a payment changes at the same moment", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    let pendingUpdate: Promise<Response> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.service.update({
        where: { id: service.id },
        data: { customerPaidAmount: "11900.00", commissionPaidAmount: "1175.00" },
      });
      pendingUpdate = api
        .patch(`/services/${service.id}`)
        .set("Authorization", `Bearer ${accessToken}`)
        .send({ contractedAmount: "13000.00" })
        .then((response) => response);
      await waitForBlockedStatement(lockService);
    });
    const response = await pendingUpdate!;

    assert.equal(response.status, 200);
    assertServiceAmounts(response.body.service, {
      contractedAmount: "13000.00",
      customerPaidAmount: "11900.00",
      grossCommission: "1200.00",
      deduction: "50.00",
      commissionPaidAmount: "1175.00",
    });
  });

  it("rejects extra fields in the payload", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const response = await api
      .patch(`/services/${service.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        contractedAmount: "13000.00",
        serviceProviderId: crypto.randomUUID(),
      });

    assert.equal(response.status, 400);
    assert.equal(
      response.body.error,
      onlyEditableAmountsMessage,
    );
  });

  it("rejects the removed commissionAmount field", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const response = await api
      .patch(`/services/${service.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        commissionAmount: "100.00",
      });

    assert.equal(response.status, 400);
    assert.equal(
      response.body.error,
      onlyEditableAmountsMessage,
    );
  });

  it("rejects an empty patch payload", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const response = await api
      .patch(`/services/${service.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({});

    assert.equal(response.status, 400);
    assert.equal(
      response.body.error,
      "At least one of contractedAmount, grossCommission, or deduction must be provided.",
    );
  });

  for (const fieldName of [
    "contractedAmount",
    "grossCommission",
    "deduction",
  ] as const) {
    it(`rejects a negative ${fieldName}`, async () => {
      const accessToken = await registerAndAuthenticate();
      const { service } = await createServiceRecord();

      const response = await api
        .patch(`/services/${service.id}`)
        .set("Authorization", `Bearer ${accessToken}`)
        .send({
          [fieldName]: "-1.00",
        });

      assert.equal(response.status, 400);
      assert.equal(
        response.body.error,
        `${fieldName} must be greater than or equal to 0.`,
      );
    });
  }

  for (const fieldName of ["contractedAmount", "grossCommission", "deduction"] as const) {
    it(`takes a ${fieldName} up to the largest amount`, async () => {
      const accessToken = await registerAndAuthenticate();
      const { service } = await createServiceRecord();
      const save = (amount: string) =>
        api.patch(`/services/${service.id}`).set("Authorization", `Bearer ${accessToken}`).send({ [fieldName]: amount });

      const saved = await save("99999999.99");
      assert.equal(saved.status, 200);
      assert.equal(saved.body.service[fieldName], "99999999.99");

      const refused = await save("100000000");
      assert.equal(refused.status, 400);
      assert.deepEqual(refused.body, { error: `${fieldName} must be at most 99999999.99.` });
    });
  }

  it("rejects malformed decimal strings", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const response = await api
      .patch(`/services/${service.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        grossCommission: "12.345",
      });

    assert.equal(response.status, 400);
    assert.equal(
      response.body.error,
      "grossCommission must be a decimal string with up to 2 decimal places or null.",
    );
  });

  it("returns not found when updating an unknown service", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .patch(`/services/${crypto.randomUUID()}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        contractedAmount: "100.00",
      });

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Service not found.");
  });

  it("rejects unauthenticated update requests", async () => {
    const { service } = await createServiceRecord();

    const response = await api
      .patch(`/services/${service.id}`)
      .send({
        contractedAmount: "100.00",
      });

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid or missing access token.");
  });
});

describe("service amounts that are sent with the ones that were loaded", { skip: !serviceTableExists }, () => {
  for (const fieldName of ["contractedAmount", "grossCommission", "deduction"] as const) {
    it(`keeps the ${fieldName} of the first of two people who save at the same moment`, async () => {
      const accessToken = await registerAndAuthenticate();
      const { service } = await createServiceRecord({ [fieldName]: null });
      const amounts = ["100000.00", "250000.00"];
      let pending: Array<Promise<Response>> = [];

      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "EventBooking" WHERE "id" = ${service.eventBookingId} FOR UPDATE`;
        pending = amounts.map((amount) =>
          patchService(accessToken, service.id, { [fieldName]: amount, was: { [fieldName]: null } }),
        );
        await waitForBlockedStatement(lockEvent, amounts.length);
      });
      const responses = await Promise.all(pending);

      const saved = responses.findIndex(({ status }) => status === 200);
      assertAnswer(responses[saved]!, 200);
      assertAnswer(responses[1 - saved]!, 409, serviceChanged);
      assert.equal((await readServiceAndEvent(service.id))[fieldName]?.toFixed(2), amounts[saved]);
    });
  }

  it("saves when the stored amounts are still the ones that were loaded", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ deduction: null });

    const response = await patchService(accessToken, service.id, {
      contractedAmount: null,
      grossCommission: "0",
      deduction: "10",
      was: { contractedAmount: "12000", grossCommission: "1200.0", deduction: null },
    });

    assertAnswer(response, 200);
    assertServiceAmounts(response.body.service, {
      contractedAmount: null,
      customerPaidAmount: "11800.00",
      grossCommission: "0.00",
      deduction: "10.00",
      commissionPaidAmount: "1150.00",
    });
  });

  it("keeps an empty amount and an amount of 0 apart, and saves nothing when one amount is refused", async () => {
    const accessToken = await registerAndAuthenticate();

    for (const [stored, was] of [
      [null, "0.00"],
      ["0.00", null],
    ] as const) {
      const { service } = await createServiceRecord({ deduction: stored === null ? null : new Prisma.Decimal(stored) });
      const before = await readServiceAndEvent(service.id);

      assertAnswer(
        await patchService(accessToken, service.id, {
          contractedAmount: "13000.00",
          deduction: "75.00",
          was: { contractedAmount: "12000.00", deduction: was },
        }),
        409,
        serviceChanged,
      );
      assert.deepEqual(await readServiceAndEvent(service.id), before);
    }
  });

  it("accepts the same request again, also when another amount has changed since", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ contractedAmount: null });
    const change = { contractedAmount: "100000.00", was: { contractedAmount: null } };
    assertAnswer(await patchService(accessToken, service.id, change), 200);
    assertAnswer(await patchService(accessToken, service.id, { deduction: "75.00" }), 200);

    const repeated = await patchService(accessToken, service.id, change);

    assertAnswer(repeated, 200);
    assertServiceAmounts(repeated.body.service, {
      contractedAmount: "100000.00",
      customerPaidAmount: "11800.00",
      grossCommission: "1200.00",
      deduction: "75.00",
      commissionPaidAmount: "1150.00",
    });
  });

  it("isn't refused because of a payment", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    await prisma.service.update({ where: { id: service.id }, data: { customerPaidAmount: "11900.00" } });

    const response = await patchService(accessToken, service.id, {
      contractedAmount: "13000.00",
      was: { contractedAmount: "12000.00" },
    });

    assertAnswer(response, 200);
    assert.equal(response.body.service.customerPaidAmount, "11900.00");
  });

  it("replaces an amount that is sent without the one that was loaded", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    for (const body of [
      { contractedAmount: "13000.00" },
      { contractedAmount: "14000.00", was: {} },
      { contractedAmount: "15000.00", deduction: "60.00", was: { deduction: "50.00" } },
    ]) {
      const response = await patchService(accessToken, service.id, body);

      assertAnswer(response, 200);
      assert.equal(response.body.service.contractedAmount, body.contractedAmount);
    }
  });

  it("rejects loaded amounts that are malformed or don't belong to a change", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const notChanged = "was can only have amounts that are also being updated.";

    for (const [body, error] of [
      [{ deduction: "1.00", was: null }, "was must be an object."],
      [{ deduction: "1.00", was: { deduction: 50 } },
        "was.deduction must be a decimal string with up to 2 decimal places or null."],
      [{ deduction: "1.00", was: { contractedAmount: "12000.00" } }, notChanged],
      [{ deduction: "1.00", was: { customerPaidAmount: "11800.00" } }, notChanged],
      [{ was: { deduction: "50.00" } },
        "At least one of contractedAmount, grossCommission, or deduction must be provided."],
    ] as const) {
      assertAnswer(await patchService(accessToken, service.id, body), 400, { error });
    }
  });
});

describe("the event of a service whose amounts are saved", { skip: !serviceTableExists }, () => {
  it("counts as changed only when an amount changes", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ deduction: null });
    const readUpdatedAt = async () => (await readServiceAndEvent(service.id)).eventBooking.updatedAt.getTime();
    const loaded = await readUpdatedAt();

    assertAnswer(
      await patchService(accessToken, service.id, {
        contractedAmount: "12000",
        grossCommission: "1200.00",
        deduction: null,
      }),
      200,
    );
    assert.equal(await readUpdatedAt(), loaded);

    assertAnswer(await patchService(accessToken, service.id, { deduction: "0.00" }), 200);
    assert.ok((await readUpdatedAt()) > loaded);
  });

  it("takes the service with it when it is deleted at the same moment", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    let pending: Promise<Response> | undefined;

    await prisma.$transaction(async (tx) => {
      await tx.eventBooking.delete({ where: { id: service.eventBookingId } });
      pending = patchService(accessToken, service.id, { contractedAmount: "13000.00" });
      await waitForBlockedStatement(lockEvent);
    });

    assertAnswer(await pending!, 404, { error: "Service not found." });
  });
});
