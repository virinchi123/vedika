import { once } from "node:events";
import { after, beforeEach } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import request from "supertest";

import { resetAuthRateLimit } from "../src/auth/auth.router.js";
import { hashPassword } from "../src/auth/password.js";
import { generateRefreshToken, hashRefreshToken, signAccessToken } from "../src/auth/tokens.js";
import { Prisma, type StaffRole } from "../src/generated/prisma/client.js";
import { app } from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { createUserRecord } from "../src/user/user.service.js";

// Given an app, supertest opens a server on a wildcard address for every request, and other
// programs can answer on the same port. One loopback server per test file avoids that.
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
server.unref();

export const api = request(server);
export const defaultPassword = "password123";

let hasValidatedTestDatabase = false;

export const assertSafeTestDatabase = async (): Promise<void> => {
  if (hasValidatedTestDatabase) {
    return;
  }

  if (process.env.NODE_ENV !== "test") {
    throw new Error("Refusing to run integration test cleanup outside NODE_ENV=test.");
  }

  const result = await prisma.$queryRaw<Array<{ current_database: string; current_schema: string }>>`
    SELECT current_database() AS current_database, current_schema() AS current_schema
  `;
  const activeDatabase = result[0]?.current_database?.toLowerCase() ?? "";
  const activeSchema = result[0]?.current_schema?.toLowerCase() ?? "";

  if (!activeDatabase.includes("test") && !activeSchema.includes("test")) {
    throw new Error(
      `Refusing to wipe database "${activeDatabase || "unknown"}" on schema "${activeSchema || "unknown"}". Configure a dedicated test database first.`,
    );
  }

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
    await prisma.payment.deleteMany();
  } catch (error) {
    if (isMissingTableError(error)) {
      return;
    }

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

// The base type that event types get by default, so it has to stay.
const otherFunctionsId = "5be87c96-240a-4ee5-a389-5d4adcafb09e";

const baseTypeNames = [
  "Marriage",
  "Reception",
  "Teenage Functions",
  "Wedding festivities",
  "Corporate Event",
  "Other Functions",
  "Birthday",
];

// Leaves the seven base types as the migration creates them in an empty database.
const resetEventBaseTypes = async () => {
  // All in the past, so a base type that a test adds is always the newest.
  const firstCreatedAt = Date.now() - baseTypeNames.length;
  const baseTypes = baseTypeNames.map((name, index) => ({
    name,
    enabled: true,
    defaultStartTime: new Date("1970-01-01T08:00:00.000Z"),
    defaultDurationInMinutes: 240,
    createdAt: new Date(firstCreatedAt + index),
    updatedAt: new Date(firstCreatedAt + index),
  }));

  await prisma.eventBaseType.deleteMany({ where: { id: { not: otherFunctionsId } } });
  await prisma.eventBaseType.update({
    where: { id: otherFunctionsId },
    data: baseTypes.find(({ name }) => name === "Other Functions")!,
  });
  await prisma.eventBaseType.createMany({ data: baseTypes.filter(({ name }) => name !== "Other Functions") });
};

export const resetDatabase = async () => {
  await assertSafeTestDatabase();
  await deleteVoiceNotesIfTableExists();
  await deletePaymentsIfTableExists();
  await deleteFilesIfTableExists();
  await deleteFollowupsIfTableExists();
  await deleteCallRecordsIfTableExists();
  await deleteServicesIfTableExists();
  await deleteCustomerInteractionsIfTableExists();
  await deleteEventBookingsIfTableExists();
  await prisma.defaultBookingConfiguration.deleteMany();
  await prisma.eventStatus.deleteMany();
  await prisma.serviceProvider.deleteMany();
  await prisma.eventType.deleteMany();
  await resetEventBaseTypes();
  await prisma.eventMatchSetting.update({ where: { id: 1 }, data: { window: "THREE_MONTHS" } });
  await prisma.session.deleteMany();
  await prisma.vendorAssignment.deleteMany();
  await prisma.userAuditEvent.deleteMany();
  await prisma.servicePackage.deleteMany();
  await prisma.serviceCategoryGrade.deleteMany();
  await prisma.serviceGrade.deleteMany();
  await prisma.serviceCategory.deleteMany();
  await prisma.user.deleteMany();
};

// Resolves when a statement starting with this text waits for a lock that another transaction holds.
export const waitForBlockedStatement = async (statementStart: string, blockedCount = 1): Promise<void> => {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const [row] = await prisma.$queryRaw<Array<{ count: number }>>`
      SELECT count(*)::int AS count FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND starts_with(ltrim(query, E' \\n'), ${statementStart})
    `;

    if (row!.count >= blockedCount) {
      return;
    }

    await delay(20);
  }

  throw new Error(`No statement starting with ${statementStart} is waiting for a lock.`);
};

// Gives an event the services that it needs before it can be booked. Package Driven, so it needs no vendor.
export const bookable = async (eventId: string): Promise<void> => {
  const id = crypto.randomUUID();

  await prisma.serviceCategory.create({
    data: {
      id,
      name: `Category ${id}`,
      grades: { create: { serviceGrade: { create: { id, name: `Grade ${id}` } } } },
    },
  });
  await prisma.servicePackage.create({
    data: { id, name: "Package", serviceCategoryId: id, serviceGradeId: id, vendorPrice: "100", customerPrice: "150" },
  });
  await prisma.eventBooking.update({
    where: { id: eventId },
    data: {
      serviceMode: "PACKAGE_DRIVEN",
      serviceCategories: {
        create: { serviceCategoryId: id, servicePackageId: id, packageVendorPrice: "100", packageCustomerPrice: "150" },
      },
    },
  });
};

let createdTestUserCount = 0;

const nextTestPhoneNumber = (): string => {
  createdTestUserCount += 1;

  return `9${String(createdTestUserCount).padStart(9, "0")}`;
};

export const createTestUser = async ({
  name = "Test User",
  phoneNumber = nextTestPhoneNumber(),
  roles = [],
}: {
  name?: string;
  phoneNumber?: string;
  roles?: StaffRole[];
} = {}): Promise<{ id: string; phoneNumber: string; password: string }> => {
  const password = "Test-pass-123!";
  const passwordHash = await hashPassword(password);
  const user = await prisma.$transaction(async (transactionClient) => {
    const createdUser = await createUserRecord(transactionClient, { name, phoneNumber, passwordHash });

    await transactionClient.userRole.createMany({
      data: roles.map((role) => ({ userId: createdUser.id, role })),
    });

    return createdUser;
  });

  return { id: user.id, phoneNumber, password };
};

// Signs in without /auth/login, which is rate limited.
export const authenticateAs = async (...roles: StaffRole[]): Promise<string> => {
  const user = await createTestUser({ roles });
  const issuedAtMs = Date.now();
  const expiresAtMs = issuedAtMs + 15 * 60 * 1000;
  const session = await prisma.session.create({
    data: {
      userId: user.id,
      refreshTokenHash: hashRefreshToken(generateRefreshToken()),
      expiresAt: new Date(expiresAtMs),
    },
  });

  return signAccessToken({ userId: user.id, sessionId: session.id, issuedAtMs, expiresAtMs });
};

// An Admin, so tests that aren't about access can use every route.
export const registerAndAuthenticate = (): Promise<string> => authenticateAs("ADMIN");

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
