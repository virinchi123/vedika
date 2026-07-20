import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Prisma } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import {
  api,
  registerAndAuthenticate,
  setupIntegrationTestLifecycle,
  waitForBlockedByBackendPid,
} from "./integration-test-utils.js";

const withTimeout = async <T>(promise: Promise<T>, timeoutMs = 5_000): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Concurrent request did not finish within ${timeoutMs}ms.`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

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
          expectedUpdatedAt: service.updatedAt.toISOString(),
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
        expectedUpdatedAt: service.updatedAt.toISOString(),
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
        expectedUpdatedAt: service.updatedAt.toISOString(),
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
        expectedUpdatedAt: firstResponse.body.service.updatedAt,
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
        expectedUpdatedAt: service.updatedAt.toISOString(),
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

  it("rejects extra fields in the payload", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const response = await api
      .patch(`/services/${service.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        expectedUpdatedAt: service.updatedAt.toISOString(),
        contractedAmount: "13000.00",
        serviceProviderId: crypto.randomUUID(),
      });

    assert.equal(response.status, 400);
    assert.equal(
      response.body.error,
      "Only contractedAmount, grossCommission, and deduction can be updated. Payment totals are read-only.",
    );
  });

  it("rejects the removed commissionAmount field", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const response = await api
      .patch(`/services/${service.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        expectedUpdatedAt: service.updatedAt.toISOString(),
        commissionAmount: "100.00",
      });

    assert.equal(response.status, 400);
    assert.equal(
      response.body.error,
      "Only contractedAmount, grossCommission, and deduction can be updated. Payment totals are read-only.",
    );
  });

  it("rejects an empty patch payload", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const response = await api
      .patch(`/services/${service.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ expectedUpdatedAt: service.updatedAt.toISOString() });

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
          expectedUpdatedAt: service.updatedAt.toISOString(),
          [fieldName]: "-1.00",
        });

      assert.equal(response.status, 400);
      assert.equal(
        response.body.error,
        `${fieldName} must be greater than or equal to 0.`,
      );
    });
  }

  for (const fieldName of ["customerPaidAmount", "commissionPaidAmount"] as const) {
    it(`rejects direct API writes to ledger-owned ${fieldName}`, async () => {
      const accessToken = await registerAndAuthenticate();
      const { service } = await createServiceRecord();

      const response = await api
        .patch(`/services/${service.id}`)
        .set("Authorization", `Bearer ${accessToken}`)
        .send({
          expectedUpdatedAt: service.updatedAt.toISOString(),
          [fieldName]: "1.00",
        });

      assert.equal(response.status, 400);
      assert.equal(
        response.body.error,
        "Only contractedAmount, grossCommission, and deduction can be updated. Payment totals are read-only.",
      );
      const stored = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
      assert.equal(stored[fieldName]?.toFixed(2), service[fieldName]?.toFixed(2));
    });
  }

  it("rejects malformed decimal strings", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const response = await api
      .patch(`/services/${service.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        expectedUpdatedAt: service.updatedAt.toISOString(),
        grossCommission: "12.345",
      });

    assert.equal(response.status, 400);
    assert.equal(
      response.body.error,
      "grossCommission must be a decimal string with up to 2 decimal places or null.",
    );
  });

  it("accepts the NUMERIC(10,2) maximum and rejects larger direct service terms", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const accepted = await api
      .patch(`/services/${service.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        expectedUpdatedAt: service.updatedAt.toISOString(),
        contractedAmount: "99999999.99",
      });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.service.contractedAmount, "99999999.99");

    const rejected = await api
      .patch(`/services/${service.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        expectedUpdatedAt: accepted.body.service.updatedAt,
        contractedAmount: "100000000.00",
      });
    assert.equal(rejected.status, 400);
    assert.equal(
      rejected.body.error,
      "contractedAmount must be at most 99999999.99.",
    );
  });

  it("requires a service version and rejects a stale legacy patch", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const missing = await api
      .patch(`/services/${service.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ contractedAmount: "13000.00" });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error, "expectedUpdatedAt must be a string.");

    const first = await api
      .patch(`/services/${service.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        expectedUpdatedAt: service.updatedAt.toISOString(),
        contractedAmount: "13000.00",
      });
    const stale = await api
      .patch(`/services/${service.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        expectedUpdatedAt: service.updatedAt.toISOString(),
        contractedAmount: "14000.00",
      });
    assert.equal(first.status, 200);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, "Service changed. Reload and retry.");
  });

  it("returns not found when updating an unknown service", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .patch(`/services/${crypto.randomUUID()}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        expectedUpdatedAt: new Date().toISOString(),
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

  it("applies service terms, payment updates, and proof-backed payment creates atomically", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service, references } = await createServiceRecord({
      customerPaidAmount: new Prisma.Decimal("0.00"),
      commissionPaidAmount: new Prisma.Decimal("0.00"),
    });
    const existingPayment = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "100.00",
        date: "2026-04-12",
        serviceId: service.id,
      });
    assert.equal(existingPayment.status, 201);

    const currentService = await prisma.service.findUniqueOrThrow({
      where: { id: service.id },
    });
    const batchKey = crypto.randomUUID();
    const nestedPaymentKey = crypto.randomUUID();
    const proofPath = `commission-proofs/${crypto.randomUUID()}.png`;
    const body = {
      expectedServiceUpdatedAt: currentService.updatedAt.toISOString(),
      serviceTerms: {
        contractedAmount: "15000.00",
        grossCommission: "1250.00",
        deduction: "75.00",
      },
      paymentUpdates: [
        {
          paymentId: existingPayment.body.payment.id,
          expectedUpdatedAt: existingPayment.body.payment.updatedAt,
          payment: {
            mode: "CASH",
            purpose: "CUSTOMER_RECEIPT",
            amount: "125.00",
            date: "2026-04-13",
            paymentProofFileId: null,
          },
        },
      ],
      paymentCreates: [
        {
          idempotencyKey: nestedPaymentKey,
          payment: {
            mode: "BANK_TRANSFER",
            purpose: "COMMISSION_PAYOUT",
            amount: "25.00",
            date: "2026-04-14",
          },
          paymentProof: {
            gcsPath: proofPath,
            extension: "png",
            originalName: "commission-proof.png",
          },
        },
      ],
    };

    const response = await api
      .post(`/services/${service.id}/financial-batches`)
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", batchKey)
      .send(body);

    assert.equal(response.status, 200);
    assert.equal(response.headers["idempotency-replayed"], "false");
    assert.equal(response.body.idempotencyReplay, false);
    assert.equal(response.body.updatedPayments.length, 1);
    assert.equal(response.body.updatedPayments[0].amount, "125.00");
    assert.equal(response.body.createdPayments.length, 1);
    assert.equal(response.body.createdPayments[0].purpose, "COMMISSION_PAYOUT");
    assert.equal(response.body.createdPayments[0].amount, "25.00");
    assert.notEqual(response.body.createdPayments[0].paymentProofFileId, null);
    assertServiceAmounts(response.body.service, {
      contractedAmount: "15000.00",
      customerPaidAmount: "125.00",
      grossCommission: "1250.00",
      deduction: "75.00",
      commissionPaidAmount: "25.00",
    });

    const createdProof = await prisma.file.findUniqueOrThrow({
      where: { gcsPath: proofPath },
    });
    assert.equal(createdProof.eventBookingId, references.eventBooking.id);
    assert.equal(
      response.body.createdPayments[0].paymentProofFileId,
      createdProof.id,
    );

    const replay = await api
      .post(`/services/${service.id}/financial-batches`)
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", batchKey)
      .send(body);
    assert.equal(replay.status, 200);
    assert.equal(replay.headers["idempotency-replayed"], "true");
    assert.equal(replay.body.idempotencyReplay, true);
    assert.deepEqual(replay.body.service, response.body.service);
    assert.deepEqual(replay.body.updatedPayments, response.body.updatedPayments);
    assert.deepEqual(replay.body.createdPayments, response.body.createdPayments);
    assert.equal(await prisma.payment.count({ where: { serviceId: service.id } }), 2);
    assert.equal(await prisma.file.count({ where: { gcsPath: proofPath } }), 1);
    assert.equal(await prisma.paymentCreationRequest.count({
      where: { idempotencyKey: nestedPaymentKey },
    }), 1);
    assert.equal(await prisma.serviceFinancialBatchRequest.count({
      where: { idempotencyKey: batchKey },
    }), 1);
  });

  it("rolls back every financial-batch change when inline proof creation fails", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service, references } = await createServiceRecord({
      customerPaidAmount: new Prisma.Decimal("0.00"),
      commissionPaidAmount: new Prisma.Decimal("0.00"),
    });
    const existingPayment = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "100.00",
        date: "2026-04-12",
        serviceId: service.id,
      });
    assert.equal(existingPayment.status, 201);
    const duplicatePath = `commission-proofs/${crypto.randomUUID()}.png`;
    await prisma.file.create({
      data: {
        gcsPath: duplicatePath,
        extension: "png",
        originalName: "already-used.png",
        eventBookingId: references.eventBooking.id,
      },
    });
    const currentService = await prisma.service.findUniqueOrThrow({
      where: { id: service.id },
    });
    const batchKey = crypto.randomUUID();

    const response = await api
      .post(`/services/${service.id}/financial-batches`)
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", batchKey)
      .send({
        expectedServiceUpdatedAt: currentService.updatedAt.toISOString(),
        serviceTerms: { contractedAmount: "7777.00" },
        paymentUpdates: [
          {
            paymentId: existingPayment.body.payment.id,
            expectedUpdatedAt: existingPayment.body.payment.updatedAt,
            payment: {
              mode: "CASH",
              purpose: "CUSTOMER_RECEIPT",
              amount: "250.00",
              date: "2026-04-13",
              paymentProofFileId: null,
            },
          },
        ],
        paymentCreates: [
          {
            idempotencyKey: crypto.randomUUID(),
            payment: {
              mode: "BANK_TRANSFER",
              purpose: "COMMISSION_PAYOUT",
              amount: "50.00",
              date: "2026-04-14",
            },
            paymentProof: {
              gcsPath: duplicatePath,
              extension: "png",
              originalName: "duplicate.png",
            },
          },
        ],
      });

    assert.equal(response.status, 409);
    assert.equal(response.body.error, "A file with that gcsPath already exists.");
    const storedService = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
    const storedPayment = await prisma.payment.findUniqueOrThrow({
      where: { id: existingPayment.body.payment.id },
    });
    assert.equal(storedService.contractedAmount?.toFixed(2), "12000.00");
    assert.equal(storedService.customerPaidAmount?.toFixed(2), "100.00");
    assert.equal(storedService.commissionPaidAmount?.toFixed(2), "0.00");
    assert.equal(storedPayment.amount.toFixed(2), "100.00");
    assert.equal(await prisma.payment.count({ where: { serviceId: service.id } }), 1);
    assert.equal(await prisma.serviceFinancialBatchRequest.count({
      where: { idempotencyKey: batchKey },
    }), 0);
  });

  it("requires financial-batch idempotency and commission proof metadata", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const currentService = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
    const body = {
      expectedServiceUpdatedAt: currentService.updatedAt.toISOString(),
      serviceTerms: {},
      paymentUpdates: [],
      paymentCreates: [
        {
          idempotencyKey: crypto.randomUUID(),
          payment: {
            mode: "BANK_TRANSFER",
            purpose: "COMMISSION_PAYOUT",
            amount: "50.00",
            date: "2026-04-14",
          },
          paymentProof: null,
        },
      ],
    };

    const missingHeader = await api
      .post(`/services/${service.id}/financial-batches`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send(body);
    const missingProof = await api
      .post(`/services/${service.id}/financial-batches`)
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", crypto.randomUUID())
      .send(body);

    assert.equal(missingHeader.status, 400);
    assert.equal(missingHeader.body.error, "Idempotency-Key is required.");
    assert.equal(missingProof.status, 400);
    assert.equal(
      missingProof.body.error,
      "Commission payout creates require paymentProof metadata.",
    );
  });

  it("enforces NUMERIC(10,2) bounds for batch service and payment inputs", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({
      customerPaidAmount: new Prisma.Decimal("0.00"),
    });

    const oversizedTerm = await api
      .post(`/services/${service.id}/financial-batches`)
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", crypto.randomUUID())
      .send({
        expectedServiceUpdatedAt: service.updatedAt.toISOString(),
        serviceTerms: { grossCommission: "100000000.00" },
        paymentUpdates: [],
        paymentCreates: [],
      });
    assert.equal(oversizedTerm.status, 400);
    assert.equal(
      oversizedTerm.body.error,
      "serviceTerms.grossCommission must be at most 99999999.99.",
    );

    const oversizedPayment = await api
      .post(`/services/${service.id}/financial-batches`)
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", crypto.randomUUID())
      .send({
        expectedServiceUpdatedAt: service.updatedAt.toISOString(),
        serviceTerms: {},
        paymentUpdates: [],
        paymentCreates: [{
          idempotencyKey: crypto.randomUUID(),
          payment: {
            mode: "CASH",
            purpose: "CUSTOMER_RECEIPT",
            amount: "100000000.00",
            date: "2026-04-14",
          },
          paymentProof: null,
        }],
      });
    assert.equal(oversizedPayment.status, 400);
    assert.equal(oversizedPayment.body.error, "amount must be at most 99999999.99.");
  });

  it("takes payment mutation locks before the service row in a financial batch", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({
      customerPaidAmount: new Prisma.Decimal("0.00"),
    });
    const created = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "100.00",
        date: "2026-04-12",
        serviceId: service.id,
      });
    const currentService = await prisma.service.findUniqueOrThrow({
      where: { id: service.id },
    });
    let responsePromise!: Promise<{ status: number }>;

    await prisma.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
        SELECT pg_backend_pid()::int AS "pid"
      `;
      await tx.$queryRaw`
        SELECT pg_advisory_xact_lock(
          hashtext('payment-mutation'),
          hashtext(${created.body.payment.id as string})
        )::text AS "lock"
      `;
      responsePromise = api
        .post(`/services/${service.id}/financial-batches`)
        .set("Authorization", `Bearer ${accessToken}`)
        .set("Idempotency-Key", crypto.randomUUID())
        .send({
          expectedServiceUpdatedAt: currentService.updatedAt.toISOString(),
          serviceTerms: {},
          paymentUpdates: [{
            paymentId: created.body.payment.id,
            expectedUpdatedAt: created.body.payment.updatedAt,
            payment: {
              mode: "CASH",
              purpose: "CUSTOMER_RECEIPT",
              amount: "125.00",
              date: "2026-04-13",
              paymentProofFileId: null,
            },
          }],
          paymentCreates: [],
        })
        .then((response) => response);
      await waitForBlockedByBackendPid(pid);

      // NOWAIT would fail under the old inverted order because the blocked
      // batch had already locked this row before waiting on our advisory lock.
      await tx.$queryRaw`
        SELECT "id" FROM "Service" WHERE "id" = ${service.id} FOR UPDATE NOWAIT
      `;
    });

    const response = await withTimeout(responsePromise);
    assert.equal(response.status, 200);
  });

  it("serializes a financial batch against direct payment update and delete without deadlock", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({
      customerPaidAmount: new Prisma.Decimal("0.00"),
    });
    const base = {
      mode: "UPI",
      purpose: "CUSTOMER_RECEIPT",
      amount: "100.00",
      date: "2026-04-12",
      serviceId: service.id,
    };
    const created = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(base);
    const serviceVersion = await prisma.service.findUniqueOrThrow({
      where: { id: service.id },
    });
    const batchBody = {
      expectedServiceUpdatedAt: serviceVersion.updatedAt.toISOString(),
      serviceTerms: {},
      paymentUpdates: [{
        paymentId: created.body.payment.id,
        expectedUpdatedAt: created.body.payment.updatedAt,
        payment: {
          mode: "CASH",
          purpose: "CUSTOMER_RECEIPT",
          amount: "150.00",
          date: "2026-04-13",
          paymentProofFileId: null,
        },
      }],
      paymentCreates: [],
    };

    const [batchUpdate, directUpdate] = await withTimeout(Promise.all([
      api
        .post(`/services/${service.id}/financial-batches`)
        .set("Authorization", `Bearer ${accessToken}`)
        .set("Idempotency-Key", crypto.randomUUID())
        .send(batchBody),
      api
        .put(`/payments/${created.body.payment.id}`)
        .set("Authorization", `Bearer ${accessToken}`)
        .send({
          ...base,
          amount: "175.00",
          expectedUpdatedAt: created.body.payment.updatedAt,
        }),
    ]));
    assert.deepEqual(
      [batchUpdate.status, directUpdate.status].sort((left, right) => left - right),
      [200, 409],
    );
    const storedPayment = await prisma.payment.findUniqueOrThrow({
      where: { id: created.body.payment.id },
    });
    let storedService = await prisma.service.findUniqueOrThrow({
      where: { id: service.id },
    });
    assert.equal(
      storedService.customerPaidAmount?.toFixed(2),
      storedPayment.amount.toFixed(2),
    );

    const freshVersion = storedPayment.updatedAt.toISOString();
    const freshServiceVersion = storedService.updatedAt.toISOString();
    const [batchDeleteRace, directDelete] = await withTimeout(Promise.all([
      api
        .post(`/services/${service.id}/financial-batches`)
        .set("Authorization", `Bearer ${accessToken}`)
        .set("Idempotency-Key", crypto.randomUUID())
        .send({
          ...batchBody,
          expectedServiceUpdatedAt: freshServiceVersion,
          paymentUpdates: [{
            ...batchBody.paymentUpdates[0],
            expectedUpdatedAt: freshVersion,
            payment: { ...batchBody.paymentUpdates[0].payment, amount: "200.00" },
          }],
        }),
      api
        .delete(`/payments/${created.body.payment.id}`)
        .set("Authorization", `Bearer ${accessToken}`),
    ]));
    assert.notEqual(batchDeleteRace.status, 500);
    assert.ok([200, 404, 409].includes(batchDeleteRace.status));
    assert.equal(directDelete.status, 204);
    assert.equal(
      await prisma.payment.findUnique({ where: { id: created.body.payment.id } }),
      null,
    );
    storedService = await prisma.service.findUniqueOrThrow({
      where: { id: service.id },
    });
    assert.equal(storedService.customerPaidAmount?.toFixed(2), "0.00");
  });

  it("creates, replaces, and removes one versioned invoice per service", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service, references } = await createServiceRecord();
    const originalEventVersion = references.eventBooking.updatedAt.toISOString();
    const firstPath = `invoices/${crypto.randomUUID()}.pdf`;

    const created = await api
      .put(`/services/${service.id}/invoice`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        expectedInvoiceFileId: null,
        expectedServiceUpdatedAt: service.updatedAt.toISOString(),
        expectedEventBookingUpdatedAt: originalEventVersion,
        invoiceFile: {
          gcsPath: firstPath,
          extension: "pdf",
          originalName: "first-invoice.pdf",
        },
      });

    assert.equal(created.status, 200);
    assert.equal(created.body.retiredInvoiceFile, null);
    assert.notEqual(created.body.service.invoiceFileId, null);
    assert.equal(created.body.service.invoiceFile.gcsPath, firstPath);
    const firstInvoiceId = created.body.service.invoiceFileId as string;
    const firstStoredFile = await prisma.file.findUniqueOrThrow({
      where: { id: firstInvoiceId },
    });
    assert.equal(firstStoredFile.eventBookingId, references.eventBooking.id);

    const currentAfterCreate = await prisma.service.findUniqueOrThrow({
      where: { id: service.id },
    });
    const staleInvoice = await api
      .put(`/services/${service.id}/invoice`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        expectedInvoiceFileId: null,
        expectedServiceUpdatedAt: currentAfterCreate.updatedAt.toISOString(),
        expectedEventBookingUpdatedAt: originalEventVersion,
        invoiceFile: {
          gcsPath: `invoices/${crypto.randomUUID()}.pdf`,
          extension: "pdf",
          originalName: "stale-invoice.pdf",
        },
      });
    assert.equal(staleInvoice.status, 409);
    assert.equal(staleInvoice.body.error, "Service invoice changed. Reload and retry.");
    assert.equal(await prisma.file.count(), 1);

    const secondPath = `invoices/${crypto.randomUUID()}.pdf`;
    const replaced = await api
      .put(`/services/${service.id}/invoice`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        expectedInvoiceFileId: firstInvoiceId,
        expectedServiceUpdatedAt: currentAfterCreate.updatedAt.toISOString(),
        expectedEventBookingUpdatedAt: originalEventVersion,
        invoiceFile: {
          gcsPath: secondPath,
          extension: "pdf",
          originalName: "replacement-invoice.pdf",
        },
      });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.body.retiredInvoiceFile.id, firstInvoiceId);
    assert.equal(replaced.body.service.invoiceFile.gcsPath, secondPath);
    const firstRetired = await prisma.file.findUniqueOrThrow({
      where: { id: firstInvoiceId },
    });
    assert.equal(firstRetired.eventBookingId, references.eventBooking.id);
    assert.notEqual(firstRetired.retiredAt, null);
    assert.equal(firstRetired.retirementReason, "SERVICE_INVOICE_REPLACED");
    assert.equal(firstRetired.retiredFromServiceId, service.id);
    assert.equal(firstRetired.retirementCompletedAt, null);
    const retiredAsProof = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "CASH",
        purpose: "CUSTOMER_RECEIPT",
        amount: "1.00",
        date: "2026-04-14",
        serviceId: service.id,
        paymentProofFileId: firstInvoiceId,
      });
    assert.equal(retiredAsProof.status, 404);
    assert.equal(retiredAsProof.body.error, "File not found.");

    const replacementReplay = await api
      .put(`/services/${service.id}/invoice`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        expectedInvoiceFileId: firstInvoiceId,
        expectedServiceUpdatedAt: currentAfterCreate.updatedAt.toISOString(),
        expectedEventBookingUpdatedAt: originalEventVersion,
        invoiceFile: {
          gcsPath: secondPath,
          extension: "pdf",
          originalName: "replacement-invoice.pdf",
        },
      });
    assert.equal(replacementReplay.status, 200);
    assert.equal(replacementReplay.body.service.invoiceFileId, replaced.body.service.invoiceFileId);
    assert.equal(replacementReplay.body.retiredInvoiceFile.id, firstInvoiceId);
    assert.equal(await prisma.file.count({ where: { gcsPath: secondPath } }), 1);

    // The durable outbox survives even if the invoice mutation response is
    // lost, while ordinary document listing hides the tombstone.
    const activeFiles = await api
      .get("/files")
      .query({ eventBookingId: references.eventBooking.id })
      .set("Authorization", `Bearer ${accessToken}`);
    assert.deepEqual(
      activeFiles.body.files.map((file: { id: string }) => file.id),
      [replaced.body.service.invoiceFileId],
    );
    const pendingRetirements = await api
      .get("/file-retirements")
      .set("Authorization", `Bearer ${accessToken}`);
    assert.equal(pendingRetirements.status, 200);
    assert.deepEqual(
      pendingRetirements.body.fileRetirements.map((file: { id: string }) => file.id),
      [firstInvoiceId],
    );
    const completed = await api
      .post(`/file-retirements/${firstInvoiceId}/complete`)
      .set("Authorization", `Bearer ${accessToken}`);
    assert.equal(completed.status, 200);
    assert.notEqual(completed.body.fileRetirement.retirementCompletedAt, null);
    const completedReplay = await api
      .post(`/file-retirements/${firstInvoiceId}/complete`)
      .set("Authorization", `Bearer ${accessToken}`);
    assert.equal(completedReplay.status, 200);
    assert.equal(
      completedReplay.body.fileRetirement.retirementCompletedAt,
      completed.body.fileRetirement.retirementCompletedAt,
    );
    const duplicateRetiredPath = await api
      .post("/files")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        gcsPath: firstPath,
        extension: "pdf",
        eventBookingId: references.eventBooking.id,
      });
    assert.equal(duplicateRetiredPath.status, 409);

    const secondInvoiceId = replaced.body.service.invoiceFileId as string;
    const currentAfterReplace = await prisma.service.findUniqueOrThrow({
      where: { id: service.id },
    });
    const removed = await api
      .put(`/services/${service.id}/invoice`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        expectedInvoiceFileId: secondInvoiceId,
        expectedServiceUpdatedAt: currentAfterReplace.updatedAt.toISOString(),
        expectedEventBookingUpdatedAt: originalEventVersion,
        invoiceFile: null,
      });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.service.invoiceFileId, null);
    assert.equal(removed.body.service.invoiceFile, null);
    assert.equal(removed.body.retiredInvoiceFile.id, secondInvoiceId);
    const secondRetired = await prisma.file.findUniqueOrThrow({
      where: { id: secondInvoiceId },
    });
    assert.equal(secondRetired.retirementReason, "SERVICE_INVOICE_REMOVED");
    assert.equal(secondRetired.retiredFromServiceId, service.id);
    assert.equal(secondRetired.retirementCompletedAt, null);
    const removalReplay = await api
      .put(`/services/${service.id}/invoice`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        expectedInvoiceFileId: secondInvoiceId,
        expectedServiceUpdatedAt: currentAfterReplace.updatedAt.toISOString(),
        expectedEventBookingUpdatedAt: originalEventVersion,
        invoiceFile: null,
      });
    assert.equal(removalReplay.status, 200);
    assert.equal(removalReplay.body.service.invoiceFileId, null);
    assert.equal(removalReplay.body.retiredInvoiceFile.id, secondInvoiceId);
    const pendingAfterRemoval = await api
      .get("/file-retirements")
      .set("Authorization", `Bearer ${accessToken}`);
    assert.deepEqual(
      pendingAfterRemoval.body.fileRetirements.map((file: { id: string }) => file.id),
      [secondInvoiceId],
    );
    const deletingTombstone = await api
      .delete(`/files/${secondInvoiceId}`)
      .set("Authorization", `Bearer ${accessToken}`);
    assert.equal(deletingTombstone.status, 409);
    assert.equal(
      deletingTombstone.body.error,
      "Cannot delete a retired file cleanup record; mark its object cleanup complete instead.",
    );
  });
});
