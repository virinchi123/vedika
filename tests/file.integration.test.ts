import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Prisma } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import {
  api,
  registerAndAuthenticate,
  setupIntegrationTestLifecycle,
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

setupIntegrationTestLifecycle();

describe("file routes", { skip: !fileEventBookingColumnExists }, () => {
  it("lists and deletes event documents without leaving a File row", async () => {
    const accessToken = await registerAndAuthenticate();
    const eventBooking = await createEventBookingRecord();
    const file = await prisma.file.create({
      data: { gcsPath: `files/${crypto.randomUUID()}.pdf`, extension: "pdf", eventBookingId: eventBooking.id },
    });
    const list = await api.get("/files").query({ eventBookingId: eventBooking.id })
      .set("Authorization", `Bearer ${accessToken}`);
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.files.map((item: { id: string }) => item.id), [file.id]);
    const deleted = await api.delete(`/files/${file.id}`).set("Authorization", `Bearer ${accessToken}`);
    assert.equal(deleted.status, 204);
    assert.equal(await prisma.file.findUnique({ where: { id: file.id } }), null);
  });

  it("returns one success and one not-found for concurrent deletion", async () => {
    const accessToken = await registerAndAuthenticate();
    const eventBooking = await createEventBookingRecord();
    const file = await prisma.file.create({
      data: {
        gcsPath: `files/${crypto.randomUUID()}.pdf`,
        extension: "pdf",
        eventBookingId: eventBooking.id,
      },
    });

    const responses = await Promise.all([
      api.delete(`/files/${file.id}`).set("Authorization", `Bearer ${accessToken}`),
      api.delete(`/files/${file.id}`).set("Authorization", `Bearer ${accessToken}`),
    ]);

    assert.deepEqual(
      responses.map((response) => response.status).sort((left, right) => left - right),
      [204, 404],
    );
    assert.equal(
      responses.find((response) => response.status === 404)?.body.error,
      "File not found.",
    );
  });

  it("rejects deletion when a payment proof commits concurrently", async () => {
    const accessToken = await registerAndAuthenticate();
    const eventBooking = await createEventBookingRecord();
    const provider = await prisma.serviceProvider.create({
      data: {
        name: `Service Provider ${crypto.randomUUID()}`,
        email: `${crypto.randomUUID()}@example.com`,
        commissionRate: 13,
      },
    });
    const service = await prisma.service.create({
      data: {
        serviceProviderId: provider.id,
        eventBookingId: eventBooking.id,
      },
    });
    const file = await prisma.file.create({
      data: {
        gcsPath: `files/${crypto.randomUUID()}.pdf`,
        extension: "pdf",
        eventBookingId: eventBooking.id,
      },
    });

    let signalPaymentInserted!: () => void;
    const paymentInserted = new Promise<void>((resolve) => {
      signalPaymentInserted = resolve;
    });
    let releasePayment!: () => void;
    const paymentCanCommit = new Promise<void>((resolve) => {
      releasePayment = resolve;
    });
    const paymentWrite = prisma.$transaction(async (tx) => {
      await tx.payment.create({
        data: {
          mode: "CASH",
          purpose: "LEGACY_UNCLASSIFIED",
          amount: new Prisma.Decimal("100.00"),
          date: new Date("2026-04-20T00:00:00.000Z"),
          serviceId: service.id,
          paymentProofFileId: file.id,
        },
      });
      signalPaymentInserted();
      await paymentCanCommit;
    });
    await paymentInserted;

    const deleteResponsePromise = api
      .delete(`/files/${file.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .then((response) => response);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    releasePayment();
    await paymentWrite;
    const deleteResponse = await deleteResponsePromise;

    assert.equal(deleteResponse.status, 409);
    assert.equal(
      deleteResponse.body.error,
      "Cannot delete a file while it is used by a voice note, call record, payment proof, or service invoice.",
    );
    assert.ok(await prisma.file.findUnique({ where: { id: file.id } }));
    assert.equal(
      (await prisma.payment.findFirstOrThrow({ where: { serviceId: service.id } })).paymentProofFileId,
      file.id,
    );
  });

  it("rejects deletion while a service invoice references the file", async () => {
    const accessToken = await registerAndAuthenticate();
    const eventBooking = await createEventBookingRecord();
    const provider = await prisma.serviceProvider.create({
      data: {
        name: `Service Provider ${crypto.randomUUID()}`,
        email: `${crypto.randomUUID()}@example.com`,
        commissionRate: 13,
      },
    });
    const file = await prisma.file.create({
      data: {
        gcsPath: `invoices/${crypto.randomUUID()}.pdf`,
        extension: "pdf",
        eventBookingId: eventBooking.id,
      },
    });
    await prisma.service.create({
      data: {
        serviceProviderId: provider.id,
        eventBookingId: eventBooking.id,
        invoiceFileId: file.id,
      },
    });

    const response = await api
      .delete(`/files/${file.id}`)
      .set("Authorization", `Bearer ${accessToken}`);
    assert.equal(response.status, 409);
    assert.equal(
      response.body.error,
      "Cannot delete a file while it is used by a voice note, call record, payment proof, or service invoice.",
    );
    assert.ok(await prisma.file.findUnique({ where: { id: file.id } }));
  });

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
});
