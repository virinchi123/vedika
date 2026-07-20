import assert from "node:assert/strict";
import { after, beforeEach } from "node:test";

import request from "supertest";

import { resetAuthRateLimit } from "../src/auth/auth.router.js";
import { databaseConfig } from "../src/config/database.js";
import {
  assertActiveTestDatabaseTarget,
  assertConfiguredTestDatabaseTarget,
  TEST_DATABASE_DESTRUCTIVE_TARGET_ENV,
} from "../src/config/test-database-safety.js";
import { Prisma } from "../src/generated/prisma/client.js";
import { app } from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { authorizeClassifiedPaymentWrite } from "../src/payment/payment-writer-version.js";

export const api = request(app);
export const defaultPassword = "password123";

let hasValidatedTestDatabase = false;

type RegistrationPayloadOverrides = Partial<{
  emailAddress: string;
  password: string;
  deviceName: string;
}>;

export const buildRegistrationPayload = (
  overrides: RegistrationPayloadOverrides = {},
) => ({
  emailAddress: "person@example.com",
  password: defaultPassword,
  deviceName: "Pixel 9",
  ...overrides,
});

export const assertSafeTestDatabase = async (): Promise<void> => {
  assertConfiguredTestDatabaseTarget({
    nodeEnv: process.env.NODE_ENV,
    database: databaseConfig.database,
    schema: databaseConfig.schema,
    destructiveTarget: process.env[TEST_DATABASE_DESTRUCTIVE_TARGET_ENV],
  });

  if (hasValidatedTestDatabase) {
    return;
  }

  const result = await prisma.$queryRaw<Array<{
    current_database: string;
    current_schema: string | null;
  }>>`
    SELECT current_database() AS current_database, current_schema() AS current_schema
  `;
  assertActiveTestDatabaseTarget({
    configuredDatabase: databaseConfig.database,
    configuredSchema: databaseConfig.schema,
    activeDatabase: result[0]?.current_database,
    activeSchema: result[0]?.current_schema ?? undefined,
  });

  hasValidatedTestDatabase = true;
};

const isMissingTableError = (error: unknown): boolean => {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2021";
};

const deleteFollowupsIfTableExists = async () => {
  try {
    await prisma.followup.deleteMany();
  } catch (error) {
    if (isMissingTableError(error)) {
      return;
    }

    throw error;
  }
};

const deleteVoiceNotesIfTableExists = async () => {
  try {
    await prisma.voiceNote.deleteMany();
  } catch (error) {
    if (isMissingTableError(error)) {
      return;
    }

    throw error;
  }
};

const deleteCallRecordsIfTableExists = async () => {
  try {
    await prisma.callRecord.deleteMany();
  } catch (error) {
    if (isMissingTableError(error)) {
      return;
    }

    throw error;
  }
};

const deleteFilesIfTableExists = async () => {
  try {
    await prisma.file.deleteMany();
  } catch (error) {
    if (isMissingTableError(error)) {
      return;
    }

    throw error;
  }
};

const deletePaymentsIfTableExists = async () => {
  try {
    await prisma.$transaction(async (tx) => {
      await authorizeClassifiedPaymentWrite(tx);
      await tx.payment.deleteMany();
    });
  } catch (error) {
    if (isMissingTableError(error)) {
      return;
    }

    throw error;
  }
};

const deletePaymentCreationRequestsIfTableExists = async () => {
  try {
    await prisma.paymentCreationRequest.deleteMany();
  } catch (error) {
    if (isMissingTableError(error)) return;
    throw error;
  }
};

const deleteServiceFinancialBatchRequestsIfTableExists = async () => {
  try {
    await prisma.serviceFinancialBatchRequest.deleteMany();
  } catch (error) {
    if (isMissingTableError(error)) return;
    throw error;
  }
};

const deleteEventBookingCreationRequestsIfTableExists = async () => {
  try {
    await prisma.eventBookingCreationRequest.deleteMany();
  } catch (error) {
    if (isMissingTableError(error)) return;
    throw error;
  }
};

const deleteServicesIfTableExists = async () => {
  try {
    await prisma.service.deleteMany();
  } catch (error) {
    if (isMissingTableError(error)) {
      return;
    }

    throw error;
  }
};

const deleteCustomerInteractionsIfTableExists = async () => {
  try {
    await prisma.customerInteraction.deleteMany();
  } catch (error) {
    if (isMissingTableError(error)) {
      return;
    }

    throw error;
  }
};

const deleteEventBookingsIfTableExists = async () => {
  try {
    await prisma.eventBooking.deleteMany();
  } catch (error) {
    if (isMissingTableError(error)) {
      return;
    }

    throw error;
  }
};

export const resetDatabase = async () => {
  await assertSafeTestDatabase();
  await deleteVoiceNotesIfTableExists();
  await deletePaymentCreationRequestsIfTableExists();
  await deleteServiceFinancialBatchRequestsIfTableExists();
  await deletePaymentsIfTableExists();
  await deleteFollowupsIfTableExists();
  await deleteCallRecordsIfTableExists();
  await deleteServicesIfTableExists();
  await deleteFilesIfTableExists();
  await deleteCustomerInteractionsIfTableExists();
  await deleteEventBookingCreationRequestsIfTableExists();
  await deleteEventBookingsIfTableExists();
  await prisma.defaultBookingConfiguration.deleteMany();
  await prisma.eventStatus.deleteMany();
  await prisma.serviceProvider.deleteMany();
  await prisma.eventType.deleteMany();
  await prisma.session.deleteMany();
  await prisma.user.deleteMany();
};

export const registerAndAuthenticate = async (
  registrationPayload = buildRegistrationPayload(),
): Promise<string> => {
  const registration = await api.post("/auth/register").send(registrationPayload);

  assert.equal(registration.status, 201);

  return registration.body.accessToken as string;
};

export const waitForBlockedByBackendPid = async (
  blockingPid: number,
  timeoutMs = 3_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const result = await prisma.$queryRaw<Array<{ blocked: boolean }>>`
      SELECT EXISTS (
        SELECT 1
        FROM pg_stat_activity AS waiter
        WHERE ${blockingPid} = ANY(pg_blocking_pids(waiter.pid))
      ) AS "blocked"
    `;
    if (result[0]?.blocked === true) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }

  throw new Error(`Timed out waiting for a transaction blocked by backend pid ${blockingPid}.`);
};

export const setupIntegrationTestLifecycle = () => {
  beforeEach(async () => {
    resetAuthRateLimit();
    await resetDatabase();
  });

  after(async () => {
    resetAuthRateLimit();
    await resetDatabase();
    await prisma.$disconnect();
  });
};
