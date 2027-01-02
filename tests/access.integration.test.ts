import assert from "node:assert/strict";
import { once } from "node:events";
import { afterEach, beforeEach, describe, it } from "node:test";

import express from "express";
import request from "supertest";

import { isAllowed, type Permission } from "../src/access/permissions.js";
import { app } from "../src/app.js";
import { authRouter } from "../src/auth/auth.router.js";
import type { Role } from "../src/auth/auth.types.js";
import type { CallRecordingObject } from "../src/call-record/call-record-storage.js";
import {
  resetCallRecordStorageForTesting,
  setCallRecordStorageForTesting,
} from "../src/call-record/call-record.service.js";
import { getDayInIndia } from "../src/lib/day-in-india.js";
import type { StaffRole } from "../src/generated/prisma/client.js";
import { createCrudRouter } from "../src/lib/crud-router.js";
import { prisma } from "../src/lib/prisma.js";
import {
  resetRecordingFetchForTesting,
  setRecordingFetchForTesting,
} from "../src/recording-fetch/recording-fetch.router.js";
import { roleAssignmentRouter } from "../src/role-assignment/role-assignment.router.js";
import { serviceCategoryRouter } from "../src/service-category/service-category.router.js";
import { serviceGradeRouter } from "../src/service-grade/service-grade.router.js";
import { storedFileRouter } from "../src/stored-file/stored-file.router.js";
import { userRouter } from "../src/user/user.router.js";
import { createRecording, MemorySource, MemoryStore } from "./fake-recordings.js";
import {
  api,
  authenticateAs,
  bookable,
  registerAndAuthenticate,
  setupIntegrationTestLifecycle,
} from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

const deniedBody = { error: "You are not authorized to perform this action." };
const today = getDayInIndia(new Date());

const recording: CallRecordingObject & { path: string } = {
  path: `call-recordings/incoming/${today.replaceAll("-", "/")}/new-call__9876543210__9123456780.mp3`,
  timeCreated: new Date(),
  recordedAt: null,
  durationMs: null,
};

beforeEach(() => {
  setCallRecordStorageForTesting({
    async *listObjects(prefix) {
      if (recording.path.startsWith(prefix)) {
        yield recording;
      }
    },
  });
  setRecordingFetchForTesting({
    source: new MemorySource([createRecording(1)]),
    store: new MemoryStore(),
    fetchFrom: new Date(0),
  });
});

afterEach(() => {
  resetCallRecordStorageForTesting();
  resetRecordingFetchForTesting();
});

const createRecords = async () => {
  const eventStatus = await prisma.eventStatus.create({ data: { name: "Enquiry", type: "PURSUIT" } });
  const nextEventStatus = await prisma.eventStatus.create({ data: { name: "Booked", type: "CONFIRMED" } });
  const eventBaseType = await prisma.eventBaseType.findFirstOrThrow({ where: { name: "Marriage" } });
  const eventType = await prisma.eventType.create({ data: { name: "Wedding" } });
  const serviceProvider = await prisma.serviceProvider.create({ data: { name: "Lights", commissionRate: 10 } });
  const bookingData = {
    mode: "PHONE_IN",
    eventStatusId: eventStatus.id,
    eventTypeId: eventType.id,
    bookingStart: new Date("2026-04-20T10:00:00.000Z"),
    bookingEnd: new Date("2026-04-20T12:00:00.000Z"),
    customerName: "Priya Sharma",
    phoneNumber1: "9876543210",
  } as const;
  const eventBooking = await prisma.eventBooking.create({ data: bookingData });
  await bookable(eventBooking.id);
  const service = await prisma.service.create({
    data: { serviceProviderId: serviceProvider.id, eventBookingId: eventBooking.id, customerPaidAmount: "100.00" },
  });
  const payment = await prisma.payment.create({
    data: {
      mode: "CASH",
      amount: "100.00",
      date: new Date("2026-04-12"),
      serviceId: service.id,
      kind: "CUSTOMER",
    },
  });
  const interactionData = { interactionType: "WALK_IN", occurredAt: new Date("2026-04-12T10:00:00.000Z") } as const;
  const customerInteraction = await prisma.customerInteraction.create({ data: interactionData });
  const followup = await prisma.followup.create({
    data: { dueDate: new Date("2026-04-24T10:00:00.000Z"), type: "BOOKING", eventBookingId: eventBooking.id },
  });
  // Still open when the first one is marked done.
  const laterFollowup = await prisma.followup.create({
    data: { dueDate: new Date("2026-04-28T10:00:00.000Z"), type: "BOOKING", eventBookingId: eventBooking.id },
  });
  const callRecord = await prisma.callRecord.create({
    data: {
      id: "existing-call",
      occurredAt: new Date("2026-04-12T10:00:00.000Z"),
      callerNumber: "9876543210",
      receiverNumber: "9123456780",
    },
  });

  const serviceCategory = await prisma.serviceCategory.create({
    data: {
      name: "Lighting",
      grades: { create: ["A", "B"].map((name) => ({ serviceGrade: { create: { name } } })) },
    },
    include: { grades: true },
  });
  const [usedGrade, freeGrade] = serviceCategory.grades;
  const servicePackage = await prisma.servicePackage.create({
    data: {
      name: "Gold",
      serviceCategoryId: serviceCategory.id,
      serviceGradeId: usedGrade!.serviceGradeId,
      vendorPrice: "100.00",
      customerPrice: "150.00",
      files: {
        create: {
          gcsPath: "documents/service-packages/gold.pdf",
          extension: "pdf",
          originalName: "gold.pdf",
          sizeInBytes: 1,
        },
      },
    },
  });

  return {
    servicePackage,
    freeGrade: freeGrade!,
    eventStatus,
    nextEventStatus,
    eventBaseType,
    eventType,
    serviceProvider,
    // Read again, because its updatedAt has changed since.
    eventBooking: await prisma.eventBooking.findUniqueOrThrow({ where: { id: eventBooking.id } }),
    service,
    payment,
    customerInteraction,
    followup,
    laterFollowup,
    callRecord,
    // Nothing refers to these, so a permitted DELETE succeeds.
    unused: {
      serviceProvider: await prisma.serviceProvider.create({ data: { name: "Unused", commissionRate: 10 } }),
      eventBooking: await prisma.eventBooking.create({ data: bookingData }),
      customerInteraction: await prisma.customerInteraction.create({ data: interactionData }),
    },
  };
};

type BusinessRequest = { id?: string; eventBookingId?: string; query?: string; body?: object };

// Every business route, with a request that succeeds for someone who is allowed to make it.
const buildRequests = (records: Awaited<ReturnType<typeof createRecords>>): Record<string, BusinessRequest> => {
  const { unused } = records;
  const eventBooking = {
    mode: "WALK_IN",
    eventStatusId: records.eventStatus.id,
    eventTypeId: records.eventType.id,
    // Those that the event has, because a Manager can't change them.
    bookingStart: records.eventBooking.bookingStart,
    bookingEnd: records.eventBooking.bookingEnd,
    customerName: "Changed",
    phoneNumber1: "9876543210",
    serviceProviderIds: [records.serviceProvider.id],
  };
  const customerInteraction = { interactionType: "PHONE_IN", occurredAt: "2026-05-12T10:00:00.000Z" };
  const payment = {
    mode: "UPI",
    amount: "250.00",
    date: "2026-05-12",
    serviceId: records.service.id,
    kind: "CUSTOMER",
    requestId: crypto.randomUUID(),
  };
  const servicePackage = {
    name: "New package",
    serviceCategoryId: records.servicePackage.serviceCategoryId,
    serviceGradeId: records.freeGrade.serviceGradeId,
    vendorPrice: "200.00",
    customerPrice: "250.00",
    comments: null,
  };

  return {
    "GET /event-bookings": {},
    "GET /event-bookings/booked-services": {},
    "GET /event-bookings/:id": { id: records.eventBooking.id },
    // Before the others that change this event, or it would be out of date.
    "PATCH /event-bookings/:id": {
      id: records.eventBooking.id,
      body: { baseUpdatedAt: records.eventBooking.updatedAt, details: { customerName: "Ananya Rao" } },
    },
    "POST /event-bookings": { body: eventBooking },
    "POST /event-bookings/search": { body: { name: "Priya" } },
    "PUT /event-bookings/:id": { id: records.eventBooking.id, body: eventBooking },
    "PATCH /event-bookings/:id/status": {
      id: records.eventBooking.id,
      body: { eventStatusId: records.nextEventStatus.id },
    },
    "DELETE /event-bookings/:id": { id: unused.eventBooking.id },
    "GET /calendar-events": { query: "?fromDate=2026-04-01&toDate=2026-04-30" },
    "GET /call-records": {},
    "GET /call-records/:id": { id: records.callRecord.id },
    "POST /call-records/sync": { body: { fromDate: today } },
    "POST /call-records/fetches": {},
    "GET /customer-interactions": {},
    "GET /customer-interactions/counts": { query: "?fromDate=2026-04-01&toDate=2026-04-30" },
    "GET /customer-interactions/:id": { id: records.customerInteraction.id },
    "POST /customer-interactions": { body: customerInteraction },
    "PUT /customer-interactions/:id": { id: records.customerInteraction.id, body: customerInteraction },
    // After the one that turns it from a walk-in into a call.
    "GET /customer-interactions/:id/event-suggestions": { id: records.customerInteraction.id },
    "PUT /customer-interactions/:id/event-bookings/:eventBookingId": {
      id: records.customerInteraction.id,
      eventBookingId: records.eventBooking.id,
    },
    "PATCH /customer-interactions/:id/event-bookings": {
      id: records.customerInteraction.id,
      body: { eventBookingIds: [records.eventBooking.id] },
    },
    // After those that tag it to this event.
    "DELETE /customer-interactions/:id/event-bookings/:eventBookingId": {
      id: records.customerInteraction.id,
      eventBookingId: records.eventBooking.id,
    },
    "PATCH /customer-interactions/:id/ignore": { id: records.customerInteraction.id, body: { ignored: true } },
    // After the one that takes its event off, because a call belongs to one event only.
    "POST /customer-interactions/:id/event": {
      id: records.customerInteraction.id,
      body: { ...eventBooking, muhurat: "2026-04-20T10:30:00.000Z", requestId: crypto.randomUUID() },
    },
    "DELETE /customer-interactions/:id": { id: unused.customerInteraction.id },
    "GET /event-base-types": {},
    "POST /event-base-types": {
      body: { name: "New base type", defaultStartTime: "09:30:00", defaultDurationInMinutes: 60 },
    },
    "PATCH /event-base-types": { body: { update: [{ id: records.eventBaseType.id, defaultDurationInMinutes: 60 }] } },
    "GET /event-match-window": {},
    "PUT /event-match-window": { body: { window: "ONE_WEEK" } },
    "GET /event-statuses": {},
    "PATCH /event-statuses": {
      body: {
        add: [{ type: "CONFIRMED", name: "New status" }],
        update: [{ id: records.eventStatus.id, name: "Changed" }],
      },
    },
    "GET /event-types": {},
    "POST /event-types": { body: { name: "New type", eventBaseTypeId: records.eventBaseType.id } },
    "PUT /event-types/:id": {
      id: records.eventType.id,
      body: { name: "Changed", eventBaseTypeId: records.eventBaseType.id },
    },
    "PATCH /event-types": {
      body: { order: [records.eventType.id], update: [{ id: records.eventType.id, enabled: false }] },
    },
    "POST /files": {
      body: {
        gcsPath: `documents/${records.eventBooking.id}/pdfs/new.pdf`,
        extension: "pdf",
        eventBookingId: records.eventBooking.id,
      },
    },
    "GET /followups": {},
    "GET /followups/:id": { id: records.followup.id },
    "POST /followups": {
      body: { dueDate: "2026-05-24T10:00:00.000Z", type: "BOOKING", eventBookingId: records.eventBooking.id },
    },
    "POST /followups/:id/done": { id: records.followup.id, body: { eventStatusId: records.nextEventStatus.id } },
    "DELETE /followups/:id": { id: records.laterFollowup.id },
    "GET /payments": {},
    "GET /payments/:id": { id: records.payment.id },
    "POST /payments": { body: payment },
    "PUT /payments/:id": { id: records.payment.id, body: payment },
    "DELETE /payments/:id": { id: records.payment.id },
    "GET /services/:id": { id: records.service.id },
    "PATCH /services/:id": { id: records.service.id, body: { contractedAmount: "500.00" } },
    "GET /service-packages": {},
    "POST /service-packages": { body: servicePackage },
    "PUT /service-packages/:id": {
      id: records.servicePackage.id,
      body: { ...servicePackage, name: "Changed", serviceGradeId: records.servicePackage.serviceGradeId },
    },
    "PATCH /service-packages/:id": { id: records.servicePackage.id, body: { enabled: false } },
    "GET /service-providers": {},
    "POST /service-providers": { body: { name: "New provider", commissionRate: 5 } },
    "PUT /service-providers/:id": { id: records.serviceProvider.id, body: { name: "Changed", commissionRate: 5 } },
    "DELETE /service-providers/:id": { id: unused.serviceProvider.id },
  };
};

// They are part of tagging a call, so they ask for business.write themselves.
const readsForWriters = ["GET /customer-interactions/:id/event-suggestions"];

// A POST, so that names don't stand in request logs, but it changes nothing.
const postsThatRead = ["POST /event-bookings/search"];

const splitRoute = (route: string) => {
  const [method, template] = route.split(" ") as [string, string];

  return { method, template, isRead: method === "GET" };
};

const send = (method: string, url: string, accessToken: string | null, body?: object) => {
  const pendingRequest = api[method.toLowerCase() as "get"](url);

  if (accessToken !== null) {
    pendingRequest.set("Authorization", `Bearer ${accessToken}`);
  }

  return body === undefined ? pendingRequest : pendingRequest.send(body);
};

const sendRoute = (
  route: string,
  { id = "", eventBookingId = "", query = "", body }: BusinessRequest,
  accessToken: string | null,
) => {
  const { method, template } = splitRoute(route);

  return send(method, template.replace(":id", id).replace(":eventBookingId", eventBookingId) + query, accessToken, body);
};

const authenticateVendorAs = async (...roles: StaffRole[]): Promise<string> => {
  const accessToken = await authenticateAs(...roles);
  const me = await send("GET", "/auth/me", accessToken);

  await prisma.vendorAssignment.create({
    data: {
      user: { connect: { id: me.body.user.id } },
      serviceCategory: { create: { name: `Category ${crypto.randomUUID()}` } },
    },
  });

  return accessToken;
};

// Every row of every table, so a change anywhere shows.
const readDatabase = async (): Promise<Record<string, unknown>> => {
  const tables = await prisma.$queryRaw<Array<{ name: string }>>`
    SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `;
  const contents: Record<string, unknown> = {};

  for (const { name } of tables) {
    const [result] = await prisma.$queryRawUnsafe<Array<{ rows: unknown }>>(
      `SELECT json_agg(t ORDER BY t::text) AS rows FROM "${name}" t`,
    );
    contents[name] = result?.rows;
  }

  return contents;
};

const assertDenied = async (response: Promise<{ status: number; body: unknown }>, label: string) => {
  const { status, body } = await response;

  assert.equal(status, 403, label);
  assert.deepEqual(body, deniedBody, label);
};

type RouterLayer = {
  name: string;
  slash: boolean;
  match: (path: string) => boolean;
  handle: { length: number; stack?: RouterLayer[] };
  route?: { path: string; methods: Record<string, boolean> };
};

const listRoutes = (layers: RouterLayer[], prefix: string): string[] =>
  layers.flatMap(({ slash, handle, route }) => {
    if (route !== undefined) {
      const path = route.path === "/" ? prefix : prefix + route.path;

      return Object.keys(route.methods).map((method) => `${method.toUpperCase()} ${path}`);
    }

    if (handle.stack === undefined) {
      return [];
    }

    assert.ok(slash, `${prefix} has a router mounted on a path, which this test can't read`);
    return listRoutes(handle.stack, prefix);
  });

describe("permissions", () => {
  const rolesByPermission: Record<Permission, Role[]> = {
    "users.manage": ["ADMIN"],
    "business.read": ["ADMIN", "MANAGER", "VIEWER"],
    "business.write": ["ADMIN", "MANAGER"],
    "event.changeTimes": ["ADMIN"],
    "eventType.chooseColor": ["ADMIN"],
  };

  for (const [permission, allowedRoles] of Object.entries(rolesByPermission) as Array<[Permission, Role[]]>) {
    it(`allows ${permission} only for ${allowedRoles.join(", ")}`, () => {
      for (const role of ["ADMIN", "MANAGER", "VENDOR", "VIEWER"] as const) {
        assert.equal(isAllowed([role], permission), allowedRoles.includes(role), role);
      }

      assert.equal(isAllowed([], permission), false);
      assert.equal(isAllowed(["OWNER" as Role], permission), false);
    });
  }

  it("adds up several roles", () => {
    assert.equal(isAllowed(["VIEWER", "MANAGER"], "business.write"), true);
    assert.equal(isAllowed(["VENDOR", "VIEWER"], "business.read"), true);
    assert.equal(isAllowed(["VENDOR", "VIEWER"], "business.write"), false);
  });
});

describe("business routes", () => {
  it("are all covered by the tests below", async () => {
    const expectedRoutes = Object.keys(buildRequests(await createRecords()));
    const uncoveredPrefixes = new Set(expectedRoutes.map((route) => `/${splitRoute(route).template.split("/")[1]}`));
    const pathlessHandlers: string[] = [];
    const otherRoutes: string[] = [];
    const businessRoutes: string[] = [];

    for (const layer of (app.router as unknown as { stack: RouterLayer[] }).stack) {
      if (layer.slash) {
        pathlessHandlers.push(`${layer.name}/${layer.handle.length}`);
        continue;
      }

      if (layer.route !== undefined) {
        otherRoutes.push(...listRoutes([layer], ""));
        continue;
      }

      if ((layer.handle as unknown) === authRouter) {
        otherRoutes.push(...listRoutes(authRouter.stack as unknown as RouterLayer[], "/auth"));
        continue;
      }

      if ((layer.handle as unknown) === userRouter) {
        otherRoutes.push(...listRoutes(userRouter.stack as unknown as RouterLayer[], "/users"));
        continue;
      }

      if ((layer.handle as unknown) === serviceCategoryRouter) {
        otherRoutes.push(...listRoutes(serviceCategoryRouter.stack as unknown as RouterLayer[], "/service-categories"));
        continue;
      }

      if ((layer.handle as unknown) === serviceGradeRouter) {
        otherRoutes.push(...listRoutes(serviceGradeRouter.stack as unknown as RouterLayer[], "/service-grades"));
        continue;
      }

      if ((layer.handle as unknown) === storedFileRouter) {
        otherRoutes.push(...listRoutes(storedFileRouter.stack as unknown as RouterLayer[], "/stored-files"));
        continue;
      }

      if ((layer.handle as unknown) === roleAssignmentRouter) {
        otherRoutes.push(...listRoutes(roleAssignmentRouter.stack as unknown as RouterLayer[], "/role-assignments"));
        continue;
      }

      const matchingPrefixes = [...uncoveredPrefixes].filter((path) => layer.match(path));

      assert.equal(
        matchingPrefixes.length,
        1,
        "each router in src/app.ts needs one path of its own, with its routes in buildRequests",
      );

      const prefix = matchingPrefixes[0]!;

      assert.ok(layer.handle.stack, `${prefix} has a handler that isn't a router, which this test can't read`);
      uncoveredPrefixes.delete(prefix);
      businessRoutes.push(...listRoutes(layer.handle.stack, prefix));
    }

    // The request id, the JSON body parser and the error handler, as name/number of parameters.
    assert.deepEqual(pathlessHandlers, ["<anonymous>/3", "jsonParser/3", "<anonymous>/4"]);

    // buildRequests has none of these. Service categories and grades are business data that a Manager can read but not
    // change, stored files are also read with POST requests, and the others give no access to business data. Apart from
    // /health, each has its own tests.
    assert.deepEqual(
      otherRoutes.sort(),
      [
        "GET /health",
        "POST /auth/login",
        "POST /auth/device-phone-whitelist",
        "POST /auth/refresh",
        "POST /auth/logout",
        "GET /auth/me",
        "GET /users",
        "POST /users",
        "DELETE /users/:id",
        "GET /service-categories",
        "POST /service-categories",
        "PUT /service-categories/:id",
        "PATCH /service-categories",
        "GET /service-grades",
        "POST /service-grades",
        "GET /stored-files",
        "POST /stored-files/details",
        "POST /stored-files/links",
        "POST /stored-files/uploads",
        "POST /stored-files/voice-note-bindings",
        "POST /stored-files/deletions",
        "GET /role-assignments",
        "POST /role-assignments/staff",
        "DELETE /role-assignments/staff/:role/:userId",
        "POST /role-assignments/vendors",
        "PATCH /role-assignments/vendors/:id",
        "DELETE /role-assignments/vendors/:id",
      ].sort(),
    );

    // Cloud Storage and Cloud Scheduler call the last two, each with its own authentication.
    assert.deepEqual(
      businessRoutes.sort(),
      [
        ...expectedRoutes,
        "POST /call-records/events/storage-finalized",
        "POST /call-records/events/fetch-due",
      ].sort(),
    );
  });

  it("answer 400 to a control character in an id, without logging an error", async (context) => {
    const logError = context.mock.method(console, "error", () => undefined);
    const accessToken = await authenticateAs("ADMIN");
    const requests = buildRequests(await createRecords());
    const before = await readDatabase();
    const assertRejected = async (route: string, businessRequest: BusinessRequest, fieldName?: string) => {
      const response = await sendRoute(route, businessRequest, accessToken);
      const label = `${route} ${fieldName ?? "path"}: ${response.status} ${response.text}`;

      assert.equal(response.status, 400, label);
      assert.match(response.body.error, /^\S+ must not contain control characters\.$/, label);

      if (fieldName !== undefined) {
        assert.equal(response.body.error.split(" ")[0], fieldName, label);
      }
    };

    for (const [route, businessRequest] of Object.entries(requests)) {
      if (businessRequest.id !== undefined) {
        await assertRejected(route, { ...businessRequest, id: "%00" });
      }
    }

    for (const method of ["PUT", "DELETE"]) {
      const route = `${method} /customer-interactions/:id/event-bookings/:eventBookingId`;
      await assertRejected(route, { ...requests[route], eventBookingId: "%00" }, "eventBookingId");
    }

    const badId = "a\0b";
    const serviceFollowup = { type: "SERVICE", eventBookingId: null };

    for (const [route, change, fieldName] of [
      ["POST /event-bookings", { eventStatusId: badId }, "eventStatusId"],
      ["POST /event-bookings", { eventTypeId: badId }, "eventTypeId"],
      ["POST /event-bookings", { serviceProviderIds: [badId] }, "serviceProviderIds[0]"],
      ["PUT /event-bookings/:id", { eventStatusId: badId }, "eventStatusId"],
      ["PATCH /event-bookings/:id", { details: { eventTypeId: badId } }, "eventTypeId"],
      ["PATCH /event-bookings/:id", { serviceProviderIds: [badId] }, "serviceProviderIds[0]"],
      ["PATCH /event-bookings/:id/status", { eventStatusId: badId }, "eventStatusId"],
      ["POST /customer-interactions", { eventBookingIds: [badId] }, "eventBookingIds[0]"],
      ["PUT /customer-interactions/:id", { eventBookingIds: [badId] }, "eventBookingIds[0]"],
      ["POST /customer-interactions/:id/event", { eventTypeId: badId }, "eventTypeId"],
      ["POST /service-providers", { serviceCategoryIds: [badId] }, "serviceCategoryIds[0]"],
      ["PATCH /event-base-types", { update: [{ id: badId, enabled: true }] }, "eventBaseTypeId"],
      ["PATCH /event-statuses", { update: [{ id: badId, enabled: true }] }, "eventStatusId"],
      ["POST /event-types", { eventBaseTypeId: badId }, "eventBaseTypeId"],
      ["PATCH /event-types", { order: [badId] }, "order[0]"],
      ["PATCH /event-types", { update: [{ id: badId, enabled: true }] }, "eventTypeId"],
      ["POST /files", { eventBookingId: badId }, "eventBookingId"],
      ["POST /followups", { eventBookingId: badId }, "eventBookingId"],
      ["POST /followups", { ...serviceFollowup, serviceProviderId: badId }, "serviceProviderId"],
      ["POST /followups", { customerInteractionId: badId }, "customerInteractionId"],
      ["POST /followups/:id/done", { eventStatusId: badId }, "eventStatusId"],
      ["POST /payments", { serviceId: badId }, "serviceId"],
      ["POST /payments", { paymentProofFileId: badId }, "paymentProofFileId"],
      ["POST /service-packages", { serviceCategoryId: badId }, "serviceCategoryId"],
      ["POST /service-packages", { serviceGradeId: badId }, "serviceGradeId"],
      ["PUT /service-packages/:id", { removeFileIds: [badId] }, "removeFileIds[0]"],
    ] as const) {
      const { body, ...request } = requests[route]!;
      await assertRejected(route, { ...request, body: { ...body, ...change } }, fieldName);
    }

    for (const [route, fieldName] of [
      ["GET /customer-interactions", "eventBookingId"],
      ["GET /followups", "eventBookingId"],
      ["GET /followups", "serviceProviderId"],
      ["GET /payments", "serviceId"],
      ["GET /payments", "eventBookingId"],
    ] as const) {
      await assertRejected(route, { query: `?${fieldName}=%00` }, fieldName);
    }

    assert.equal(logError.mock.callCount(), 0);
    assert.deepEqual(await readDatabase(), before);
  });

  for (const [caller, authenticate] of [
    ["an Admin", () => authenticateAs("ADMIN")],
    ["registerAndAuthenticate()", () => registerAndAuthenticate()],
    ["a Manager", () => authenticateAs("MANAGER")],
    ["a Manager who is also a Viewer", () => authenticateAs("MANAGER", "VIEWER")],
  ] as const) {
    it(`let ${caller} read and change everything`, async (context) => {
      context.mock.method(console, "info", () => undefined);
      const accessToken = await authenticate();

      for (const [route, businessRequest] of Object.entries(buildRequests(await createRecords()))) {
        const before = await readDatabase();
        const response = await sendRoute(route, businessRequest, accessToken);

        assert.ok(response.ok, `${route}: ${response.status} ${response.text}`);

        // Proves that these requests would show up in the "changes nothing" tests.
        if (!splitRoute(route).isRead && !postsThatRead.includes(route)) {
          assert.notDeepEqual(await readDatabase(), before, route);
        }
      }
    });
  }

  for (const [caller, authenticate, canRead] of [
    ["a Viewer", () => authenticateAs("VIEWER"), true],
    ["a Vendor who is also a Viewer", () => authenticateVendorAs("VIEWER"), true],
    ["a Vendor", () => authenticateVendorAs(), false],
    ["a user without a role", () => authenticateAs(), false],
  ] as const) {
    it(`let ${caller} ${canRead ? "read everything except what is for tagging, and change nothing" : "read and change nothing"}`, async (context) => {
      context.mock.method(console, "info", () => undefined);
      const accessToken = await authenticate();
      const requests = Object.entries(buildRequests(await createRecords()));
      const before = await readDatabase();

      for (const [route, businessRequest] of requests) {
        const { method, template, isRead } = splitRoute(route);
        const { id = "", query = "" } = businessRequest;
        const passesRouter = isRead && canRead;
        const isAnswered = passesRouter && !readsForWriters.includes(route);

        if (isRead) {
          const head = await send("HEAD", template.replace(":id", id) + query, accessToken);

          assert.equal(head.status, isAnswered ? 200 : 403, `HEAD ${template}`);
        }

        if (isAnswered) {
          const response = await sendRoute(route, businessRequest, accessToken);

          assert.equal(response.status, 200, `${route}: ${response.text}`);
          continue;
        }

        await assertDenied(sendRoute(route, businessRequest, accessToken), route);

        for (const url of [
          `${template.replace(":id", id)}/${query}`,
          template.toUpperCase().replace(":ID", id) + query,
          // Would be 404 or 400 for someone with access.
          `${template.replace(":id", "unknown")}?limit=invalid`,
          // These reach no route, so only the router can deny them.
          ...(passesRouter ? [] : [`${template.replace(":id", "%zz")}`, `${template}/no/such/route`]),
        ]) {
          await assertDenied(send(method, url, accessToken), `${method} ${url}`);
          await assertDenied(send(method, url, accessToken, businessRequest.body ?? {}), `${method} ${url} with a body`);
        }
      }

      assert.deepEqual(await readDatabase(), before);
    });
  }

  it("treat a method they don't offer as a change", async () => {
    const accessToken = await authenticateAs("VIEWER");

    for (const prefix of ["/event-bookings", "/call-records", "/services"]) {
      for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
        await assertDenied(send(method, `${prefix}/unknown/unknown`, accessToken), `${method} ${prefix}`);
      }
    }
  });

  it("reject a caller without a token", async () => {
    const requests = Object.entries(buildRequests(await createRecords()));
    const before = await readDatabase();

    for (const [route, businessRequest] of requests) {
      const response = await sendRoute(route, businessRequest, null);

      assert.equal(response.status, 401, route);
      assert.deepEqual(response.body, { error: "Invalid or missing access token." }, route);
    }

    assert.deepEqual(await readDatabase(), before);
  });

  it("deny a Manager's existing token as soon as the role is removed", async () => {
    const accessToken = await authenticateAs("MANAGER");

    assert.equal((await send("GET", "/event-types", accessToken)).status, 200);

    await prisma.userRole.deleteMany();

    await assertDenied(send("GET", "/event-types", accessToken), "GET");
    await assertDenied(send("POST", "/event-types", accessToken, { name: "Wedding" }), "POST");
    assert.equal(await prisma.eventType.count(), 0);

    const me = await send("GET", "/auth/me", accessToken);

    assert.equal(me.status, 200);
    assert.deepEqual(me.body.user.roles, []);
  });
});

describe("every answer", () => {
  it("is marked as not to be stored", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const eventBaseType = await prisma.eventBaseType.findFirstOrThrow();
    const assertNotStored = async (pendingRequest: ReturnType<typeof send>, status: number, label: string) => {
      const response = await pendingRequest;

      assert.equal(response.status, status, `${label}: ${response.text}`);
      assert.equal(response.headers["cache-control"], "no-store", label);

      return response;
    };

    await assertNotStored(send("GET", "/health", null), 200, "the health check");
    await assertNotStored(send("GET", "/event-types", null), 401, "a refusal");
    await assertNotStored(send("GET", "/no/such/route", accessToken), 404, "an unknown path");
    await assertNotStored(
      send("POST", "/event-types", accessToken).type("json").send("{"),
      400,
      "a body that can't be read",
    );
    await assertNotStored(
      send("POST", "/event-types", accessToken, { name: "Wedding", eventBaseTypeId: eventBaseType.id }),
      201,
      "a change",
    );

    const list = await assertNotStored(send("GET", "/event-types", accessToken), 200, "a list");

    await assertNotStored(
      send("GET", "/event-types", accessToken).set("If-None-Match", list.headers.etag!),
      304,
      "a list that the caller already has",
    );
  });
});

describe("createCrudRouter", () => {
  it("applies the permissions it is given, including to routes added later", async (context) => {
    const router = createCrudRouter({
      permissions: { read: "business.read", write: "users.manage" },
      list: {
        responseKey: "items",
        parseInput: () => undefined,
        handler: async () => ({ items: [], pageInfo: { limit: 20, hasNextPage: false, nextCursor: null } }),
      },
    });
    router.post("/later", (_request, response) => {
      response.status(204).send();
    });
    const server = express().use("/items", router).listen(0, "127.0.0.1");
    context.after(() => server.close());
    await once(server, "listening");

    const statusesFor = async (accessToken: string) => {
      const authorization = `Bearer ${accessToken}`;
      const list = await request(server).get("/items").set("Authorization", authorization);
      const later = await request(server).post("/items/later").set("Authorization", authorization);

      return [list.status, later.status];
    };

    assert.deepEqual(await statusesFor(await authenticateAs("ADMIN")), [200, 204]);
    assert.deepEqual(await statusesFor(await authenticateAs("MANAGER")), [200, 403]);
    assert.deepEqual(await statusesFor(await authenticateAs()), [403, 403]);
  });
});
