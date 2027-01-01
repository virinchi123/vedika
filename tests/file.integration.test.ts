import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Prisma } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import {
  api,
  registerAndAuthenticate,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";

const fileEventBookingColumnExists = await (async () => {
  const result = await prisma.$queryRaw<Array<{ exists: boolean }>>`
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'File'
        AND column_name = 'eventBookingId'
    ) AS "exists"
  `;

  return result[0]?.exists ?? false;
})();

const createEventBookingRecord = async () => {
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

const createFileRecord = async () => {
  return prisma.file.create({
    data: {
      gcsPath: `files/${crypto.randomUUID()}.pdf`,
      extension: "pdf",
      originalName: "booking-notes.pdf",
    },
  });
};

const registerFile = (accessToken: string, file: Record<string, unknown>) =>
  api.post("/files").set("Authorization", `Bearer ${accessToken}`).send(file);

setupIntegrationTestLifecycle();

describe("file routes", { skip: !fileEventBookingColumnExists }, () => {
  it("rejects unauthenticated create requests", async () => {
    const eventBooking = await createEventBookingRecord();

    const response = await api.post("/files").send({
      gcsPath: `files/${crypto.randomUUID()}.pdf`,
      extension: "pdf",
      originalName: "booking-notes.pdf",
      eventBookingId: eventBooking.id,
    });

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid or missing access token.");
  });

  it("creates a file with a required event booking id", async () => {
    const accessToken = await registerAndAuthenticate();
    const eventBooking = await createEventBookingRecord();

    const response = await api
      .post("/files")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        gcsPath: `files/${crypto.randomUUID()}.pdf`,
        extension: "pdf",
        originalName: "booking-notes.pdf",
        eventBookingId: eventBooking.id,
      });

    assert.equal(response.status, 201);
    assert.equal(response.body.file.gcsPath.endsWith(".pdf"), true);
    assert.equal(response.body.file.extension, "pdf");
    assert.equal(response.body.file.originalName, "booking-notes.pdf");
    assert.equal(response.body.file.eventBookingId, eventBooking.id);

    const storedFiles = await prisma.$queryRaw<Array<{
      id: string;
      gcsPath: string;
      extension: string;
      originalName: string | null;
      eventBookingId: string | null;
    }>>`
      SELECT
        "id",
        "gcsPath",
        "extension",
        "originalName",
        "eventBookingId"
      FROM "File"
      WHERE "id" = ${response.body.file.id}
    `;

    assert.deepEqual(storedFiles[0], {
      id: response.body.file.id,
      gcsPath: response.body.file.gcsPath,
      extension: "pdf",
      originalName: "booking-notes.pdf",
      eventBookingId: eventBooking.id,
    });
  });

  it("returns 404 when creating a file with a missing event booking", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/files")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        gcsPath: `files/${crypto.randomUUID()}.pdf`,
        extension: "pdf",
        originalName: "booking-notes.pdf",
        eventBookingId: crypto.randomUUID(),
      });

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Event booking not found.");
  });

  it("returns 400 when eventBookingId is missing", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/files")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        gcsPath: `files/${crypto.randomUUID()}.pdf`,
        extension: "pdf",
        originalName: "booking-notes.pdf",
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "eventBookingId must be a string.");
  });

  it("returns 400 when gcsPath is missing", async () => {
    const accessToken = await registerAndAuthenticate();
    const eventBooking = await createEventBookingRecord();

    const response = await api
      .post("/files")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        extension: "pdf",
        originalName: "booking-notes.pdf",
        eventBookingId: eventBooking.id,
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "gcsPath must be a string.");
  });

  it("returns 400 when extension is missing", async () => {
    const accessToken = await registerAndAuthenticate();
    const eventBooking = await createEventBookingRecord();

    const response = await api
      .post("/files")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        gcsPath: `files/${crypto.randomUUID()}.pdf`,
        originalName: "booking-notes.pdf",
        eventBookingId: eventBooking.id,
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "extension must be a string.");
  });

  it("returns 400 when a text has control characters", async () => {
    const accessToken = await registerAndAuthenticate();
    const eventBooking = await createEventBookingRecord();
    const file = {
      gcsPath: `files/${crypto.randomUUID()}.pdf`,
      extension: "pdf",
      originalName: "booking-notes.pdf",
      eventBookingId: eventBooking.id,
    };

    for (const field of ["gcsPath", "extension", "originalName"]) {
      const response = await api
        .post("/files")
        .set("Authorization", `Bearer ${accessToken}`)
        .send({ ...file, [field]: "a\0b" });

      assert.equal(response.status, 400);
      assert.deepEqual(response.body, { error: `${field} must not contain control characters.` });
    }
  });

  it("returns 409 when creating a file with a duplicate gcsPath", async () => {
    const accessToken = await registerAndAuthenticate();
    const eventBooking = await createEventBookingRecord();
    const existingFile = await createFileRecord();

    const response = await api
      .post("/files")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        gcsPath: existingFile.gcsPath,
        extension: "pdf",
        originalName: "booking-notes.pdf",
        eventBookingId: eventBooking.id,
      });

    assert.equal(response.status, 409);
    assert.equal(response.body.error, "A file with that gcsPath already exists.");
  });

  it("answers a repeated request with the same file and changes nothing in it", async () => {
    const accessToken = await registerAndAuthenticate();
    const eventBooking = await createEventBookingRecord();
    const file = {
      gcsPath: `documents/${eventBooking.id}/payment-proofs/proof.jpg`,
      extension: "jpg",
      originalName: "proof.jpg",
      eventBookingId: eventBooking.id,
    };
    const first = await registerFile(accessToken, file);
    const stored = await prisma.file.findMany();

    const repeated = await registerFile(accessToken, file);
    const renamed = await registerFile(accessToken, { ...file, extension: "png", originalName: "other.png" });

    assert.equal(first.status, 201);
    assert.deepEqual([repeated.status, repeated.body], [200, first.body]);
    assert.deepEqual([renamed.status, renamed.body], [200, first.body]);
    assert.deepEqual(await prisma.file.findMany(), stored);
  });

  it("answers a repeated request with the same file when it is already the proof of a payment", async () => {
    const accessToken = await registerAndAuthenticate();
    const { id: eventBookingId } = await createEventBookingRecord();
    const file = { gcsPath: `documents/${eventBookingId}/payment-proofs/proof.jpg`, extension: "jpg", eventBookingId };
    const first = await registerFile(accessToken, file);
    await prisma.payment.create({
      data: {
        kind: "CUSTOMER",
        mode: "UPI",
        amount: "10.00",
        date: new Date("2026-04-12"),
        paymentProofFile: { connect: { id: first.body.file.id } },
        service: {
          create: {
            eventBooking: { connect: { id: eventBookingId } },
            serviceProvider: { create: { name: "Lights", commissionRate: 10 } },
          },
        },
      },
    });

    const repeated = await registerFile(accessToken, file);

    assert.deepEqual([repeated.status, repeated.body], [200, first.body]);
  });

  it("returns 409 when the path belongs to something other than a document of this event", async () => {
    const accessToken = await registerAndAuthenticate();
    const { id: eventBookingId } = await createEventBookingRecord();
    const otherEventBooking = await createEventBookingRecord();
    const servicePackage = await prisma.servicePackage.create({
      data: {
        name: "Gold",
        vendorPrice: "1.00",
        customerPrice: "2.00",
        serviceCategoryGrade: {
          create: {
            serviceCategory: { create: { name: "Lighting" } },
            serviceGrade: { create: { name: "A" } },
          },
        },
      },
    });

    for (const [owner, data] of Object.entries({
      "another event": { eventBookingId: otherEventBooking.id },
      "a service package": { servicePackageId: servicePackage.id },
      "a service package, with this event": { eventBookingId, servicePackageId: servicePackage.id },
      "a call recording": {
        eventBookingId,
        callRecords: {
          create: {
            id: crypto.randomUUID(),
            occurredAt: new Date("2026-04-20T10:00:00.000Z"),
            callerNumber: "9000000001",
            receiverNumber: "9111111111",
          },
        },
      },
      "a voice note": {
        eventBookingId,
        voiceNotes: {
          create: {
            customerInteraction: {
              create: { interactionType: "WALK_IN", occurredAt: new Date("2026-04-20T10:00:00.000Z") },
            },
          },
        },
      },
    } satisfies Record<string, Partial<Prisma.FileCreateInput & Prisma.FileUncheckedCreateInput>>)) {
      const gcsPath = `files/${crypto.randomUUID()}.pdf`;
      await prisma.file.create({ data: { gcsPath, extension: "pdf", ...data } });

      const response = await registerFile(accessToken, { gcsPath, extension: "pdf", eventBookingId });

      assert.deepEqual(
        [response.status, response.body],
        [409, { error: "A file with that gcsPath already exists." }],
        owner,
      );
    }
  });

  it("saves one file when the same path is sent twice at the same moment", async () => {
    const accessToken = await registerAndAuthenticate();
    const [first, second] = [await createEventBookingRecord(), await createEventBookingRecord()];

    for (const [eventBookingIds, statuses] of [
      [[first.id, first.id], [200, 201]],
      [[first.id, second.id], [201, 409]],
    ] as const) {
      const gcsPath = `files/${crypto.randomUUID()}.pdf`;
      const { pending } = await prisma.$transaction(async (transactionClient) => {
        // Holds back inserts but not reads, so both requests find the path free.
        await transactionClient.$executeRaw`LOCK TABLE "File" IN SHARE MODE`;
        const pending = eventBookingIds.map((eventBookingId) =>
          // Calling then() is what sends it.
          registerFile(accessToken, { gcsPath, extension: "pdf", eventBookingId }).then((response) => response),
        );
        await waitForBlockedStatement('INSERT INTO "File"', 2);

        return { pending };
      });
      const answers = await Promise.all(pending);
      const [stored, ...others] = await prisma.file.findMany({ where: { gcsPath }, select: { id: true } });

      assert.deepEqual(answers.map(({ status }) => status).sort(), statuses);
      assert.deepEqual(others, []);

      for (const { status, body } of answers.filter(({ status }) => status !== 409)) {
        assert.equal(body.file.id, stored?.id, String(status));
      }
    }
  });
});
