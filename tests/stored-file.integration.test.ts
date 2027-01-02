import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import type { Response } from "supertest";

import { getFileBucketName } from "../src/config/storage.js";
import type { StaffRole } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import { packLabels } from "../src/stored-file/stored-file.labels.js";
import {
  resetStoredFileStorageForTesting,
  setStoredFileStorageForTesting,
} from "../src/stored-file/stored-file.service.js";
import { GoogleStoredFileStorage, type StoredFileStorage } from "../src/stored-file/stored-file.storage.js";
import { connectToFakeGoogleStorage, startFakeGoogleStorage, type FakeGoogleStorage } from "./fake-google-storage.js";
import {
  api,
  authenticateAs,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";
import { MemoryStorage } from "./memory-storage.js";

const fileBucketName = getFileBucketName();
const gcsPath = "documents/event-1/pdfs/menu.pdf";
const voiceNotePath = "walk-ins/event-1/note-1.m4a";
const voiceNoteLabels = { eventBookingId: "event-1", documentKind: "voice-note", operationId: "note-1" };
const binding = {
  gcsPath: voiceNotePath,
  eventBookingId: "event-1",
  operationId: "note-1",
  interactionId: "interaction-1",
  voiceNoteId: "voice-note-1",
};
const boundLabels = { ...voiceNoteLabels, interactionId: "interaction-1", voiceNoteId: "voice-note-1" };
const storageMessage = "File storage could not be reached.";
const boundElsewhereMessage = "The voice note belongs to another recording.";

let storage: MemoryStorage;

setupIntegrationTestLifecycle();

beforeEach(() => {
  storage = new MemoryStorage();
  setStoredFileStorageForTesting(storage);
});

afterEach(resetStoredFileStorageForTesting);

const list = (accessToken: string | null, query: object | string) => {
  const request = api.get("/stored-files").query(query);
  return accessToken === null ? request : request.set("Authorization", `Bearer ${accessToken}`);
};

type PostRoute = "details" | "links" | "uploads" | "voice-note-bindings" | "deletions";

const post = (accessToken: string | null, route: PostRoute, body: object) => {
  const request = api.post(`/stored-files/${route}`).send(body);
  return accessToken === null ? request : request.set("Authorization", `Bearer ${accessToken}`);
};

const sendReads = async (accessToken: string | null): Promise<Response[]> => [
  await list(accessToken, { eventBookingId: "event-1", kind: "documents" }),
  await post(accessToken, "details", { gcsPath }),
  await post(accessToken, "links", { gcsPath }),
];

const sendChanges = async (accessToken: string | null): Promise<Response[]> => [
  await post(accessToken, "uploads", { gcsPath, sizeInBytes: 5, labels: { eventBookingId: "event-1" } }),
  await post(accessToken, "voice-note-bindings", binding),
  await post(accessToken, "deletions", { gcsPath }),
];

const sendAll = async (accessToken: string | null): Promise<Response[]> => [
  ...(await sendReads(accessToken)),
  ...(await sendChanges(accessToken)),
];

const assertAll = (responses: Response[], status: number, error?: string): void => {
  for (const response of responses) {
    assert.equal(response.status, status, response.text);
    assert.equal(response.headers["cache-control"], "no-store");

    if (error !== undefined) {
      assert.deepEqual(response.body, { error });
    }
  }
};

const authenticateVendor = async (): Promise<string> => {
  const accessToken = await authenticateAs();
  const user = await prisma.user.findFirstOrThrow();

  await prisma.vendorAssignment.create({
    data: { user: { connect: { id: user.id } }, serviceCategory: { create: { name: "Lighting" } } },
  });

  return accessToken;
};

describe("access to stored files", () => {
  const forbidden = "You are not authorized to perform this action.";

  beforeEach(() => {
    storage.add(gcsPath);
    storage.add(voiceNotePath, { labels: voiceNoteLabels });
  });

  for (const role of ["ADMIN", "MANAGER", "VIEWER"] satisfies StaffRole[]) {
    it(`lets ${role} read`, async () => {
      assertAll(await sendReads(await authenticateAs(role)), 200);
    });
  }

  for (const role of ["ADMIN", "MANAGER"] satisfies StaffRole[]) {
    it(`lets ${role} change files`, async () => {
      const responses = await sendChanges(await authenticateAs(role));

      assert.deepEqual(responses.map(({ status }) => status), [201, 200, 204]);
      assert.ok(responses.every(({ headers }) => headers["cache-control"] === "no-store"));
    });
  }

  it("denies VIEWER every change, without a request to the storage", async () => {
    assertAll(await sendChanges(await authenticateAs("VIEWER")), 403, forbidden);
    assert.deepEqual(storage.calls, []);
  });

  for (const [caller, authenticate] of [
    ["a Vendor", authenticateVendor],
    ["someone without a role", () => authenticateAs()],
  ] as const) {
    it(`denies ${caller}`, async () => {
      assertAll(await sendAll(await authenticate()), 403, forbidden);
      assert.deepEqual(storage.calls, []);
    });
  }

  it("rejects a caller without a session", async () => {
    assertAll(await sendAll(null), 401, "Invalid or missing access token.");
    assert.deepEqual(storage.calls, []);
  });

  it("ends as soon as the role is removed", async () => {
    const accessToken = await authenticateAs("MANAGER");
    assertAll(await sendReads(accessToken), 200);

    await prisma.userRole.deleteMany();

    assertAll(await sendAll(accessToken), 403, forbidden);
  });

  it("ends as soon as the user is deleted", async () => {
    const admin = await authenticateAs("ADMIN");
    const accessToken = await authenticateAs("MANAGER");
    const manager = await prisma.user.findFirstOrThrow({ where: { roles: { some: { role: "MANAGER" } } } });
    assertAll(await sendReads(accessToken), 200);

    const deletion = await api.delete(`/users/${manager.id}`).set("Authorization", `Bearer ${admin}`);
    assert.equal(deletion.status, 204);

    assertAll(await sendAll(accessToken), 401);
  });
});

describe("GET /stored-files", () => {
  const listPaths = async (kind: string): Promise<string[]> => {
    const response = await list(await authenticateAs("VIEWER"), { eventBookingId: "event-1", kind });
    assert.equal(response.status, 200, response.text);
    return response.body.files.map((file: { gcsPath: string }) => file.gcsPath);
  };

  beforeEach(() => {
    const createdAt = (day: number) => `2026-12-${day}T10:00:00.000Z`;

    storage.add("documents/event-1/pdfs/oldest.pdf", { createdAt: createdAt(11) });
    storage.add("documents/event-1/voice-notes/note.m4a", { createdAt: createdAt(12) });
    storage.add("documents/event-1/files/labelled.m4a", {
      createdAt: createdAt(12),
      labels: { documentKind: "voice-note" },
    });
    storage.add("documents/event-1/images/newest.jpg", { createdAt: createdAt(15) });
    storage.add("documents/event-1/older-layout.pdf", {
      createdAt: createdAt(14),
      labels: { documentKind: "payment-proof" },
    });
    storage.add("documents/event-1/", { createdAt: createdAt(16) });
    storage.add("walk-ins/event-1/older.m4a", { createdAt: createdAt(10) });
    storage.add("walk-ins/event-1/newer.m4a", { createdAt: createdAt(13) });
    storage.add("walk-ins/event-1/", { createdAt: createdAt(16) });
    storage.add("documents/event-10/pdfs/other-event.pdf");
    storage.add("walk-ins/event-10/other-event.m4a");
  });

  it("lists an event's documents, newest first, without its voice notes", async () => {
    assert.deepEqual(await listPaths("documents"), [
      "documents/event-1/images/newest.jpg",
      "documents/event-1/older-layout.pdf",
      "documents/event-1/pdfs/oldest.pdf",
    ]);
  });

  it("lists an event's voice notes from both places, newest first", async () => {
    assert.deepEqual(await listPaths("voice-notes"), [
      "walk-ins/event-1/newer.m4a",
      "documents/event-1/voice-notes/note.m4a",
      "walk-ins/event-1/older.m4a",
    ]);
  });

  it("answers with an empty list when there are no files", async () => {
    storage.files.clear();

    assert.deepEqual(await listPaths("documents"), []);
    assert.deepEqual(await listPaths("voice-notes"), []);
  });

  it("answers with exactly the fields of a stored file", async () => {
    storage.files.clear();
    storage.add(gcsPath, { labels: { originalName: "పెళ్లి.pdf" }, hasDownloadToken: true });

    const response = await list(await authenticateAs("VIEWER"), { eventBookingId: "event-1", kind: "documents" });

    assert.deepEqual(response.body, {
      files: [
        {
          gcsPath,
          sizeInBytes: 5,
          contentType: "application/pdf",
          createdAt: "2026-12-29T10:00:00.000Z",
          labels: { originalName: "పెళ్లి.pdf" },
        },
      ],
    });
  });

  it("refuses an invalid event or kind", async () => {
    const accessToken = await authenticateAs("VIEWER");
    const assertRefused = async (query: object | string, error: string) => {
      const response = await list(accessToken, query);

      assert.equal(response.status, 400, JSON.stringify(query));
      assert.deepEqual(response.body, { error });
    };

    for (const eventBookingId of ["", "event/1", "..", "event 1", "event-1\n", "a".repeat(129)]) {
      await assertRefused({ eventBookingId, kind: "documents" }, "eventBookingId is invalid.");
    }

    await assertRefused({ kind: "documents" }, "eventBookingId is invalid.");
    await assertRefused("eventBookingId=event-1&eventBookingId=event-2&kind=documents", "eventBookingId is invalid.");

    for (const kind of ["", "recordings", "Documents"]) {
      await assertRefused({ eventBookingId: "event-1", kind }, "kind must be documents or voice-notes.");
    }

    await assertRefused({ eventBookingId: "event-1" }, "kind must be documents or voice-notes.");
    await assertRefused(
      "eventBookingId=event-1&kind=documents&kind=documents",
      "kind must be documents or voice-notes.",
    );

    assert.equal((await list(accessToken, { eventBookingId: "a".repeat(128), kind: "documents" })).status, 200);
  });
});

describe("POST /stored-files/details", () => {
  it("answers with exactly the fields of a stored file", async () => {
    storage.add(gcsPath, { contentType: null, labels: { originalName: "Menu.pdf" }, hasDownloadToken: true });

    const response = await post(await authenticateAs("VIEWER"), "details", { gcsPath });

    assert.equal(response.status, 200, response.text);
    assert.deepEqual(response.body, {
      file: {
        gcsPath,
        sizeInBytes: 5,
        contentType: null,
        createdAt: "2026-12-29T10:00:00.000Z",
        labels: { originalName: "Menu.pdf" },
      },
    });
  });

  it("answers null for a file that isn't there", async () => {
    const response = await post(await authenticateAs("VIEWER"), "details", { gcsPath });

    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { file: null });
  });
});

describe("POST /stored-files/links", () => {
  it("links to one file for 10 minutes and changes nothing", async () => {
    const recording = "call-recordings/incoming/2026/12/29/call-1.mp3";
    storage.add(recording);
    const filesBefore = new Map(storage.files);
    const earliest = Date.now() + 10 * 60_000;

    const response = await post(await authenticateAs("VIEWER"), "links", { gcsPath: recording });

    assert.equal(response.status, 200, response.text);
    assert.deepEqual(Object.keys(response.body), ["link"]);
    assert.deepEqual(Object.keys(response.body.link).sort(), ["expiresAt", "url"]);

    const { url, expiresAt } = response.body.link;
    const { pathname, searchParams } = new URL(url);

    assert.equal(pathname, `/${recording}`);
    assert.equal(searchParams.get("expiresAt"), expiresAt);
    assert.ok(Date.parse(expiresAt) >= earliest && Date.parse(expiresAt) <= Date.now() + 10 * 60_000, expiresAt);
    assert.deepEqual(storage.files, filesBefore);
  });

  it("removes a permanent link before it signs", async () => {
    storage.add(gcsPath, { hasDownloadToken: true });

    const response = await post(await authenticateAs("VIEWER"), "links", { gcsPath });

    assert.equal(response.status, 200, response.text);
    assert.equal(new URL(response.body.link.url).searchParams.get("hasDownloadToken"), "false");
    assert.equal(storage.files.get(gcsPath)?.hasDownloadToken, false);
  });

  it("gives no link when the permanent one can't be removed", async (context) => {
    context.mock.method(console, "error", () => undefined);
    storage.add(gcsPath, { hasDownloadToken: true });
    storage.failures.set("removeDownloadToken", new Error("no"));

    const response = await post(await authenticateAs("VIEWER"), "links", { gcsPath });

    assert.equal(response.status, 502);
    assert.deepEqual(response.body, { error: storageMessage });
  });

  it("answers null for a file that isn't there", async () => {
    const response = await post(await authenticateAs("VIEWER"), "links", { gcsPath });

    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { link: null });
  });
});

describe("POST /stored-files/uploads", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const labels = { eventBookingId: "event-1", originalName: "పెళ్లి 📄.pdf", documentKind: "document" };
  const maxSize = 100 * 1024 * 1024;
  const maxPackageFileSize = 10 * 1024 * 1024;
  const packagePath = "documents/service-packages/gold.pdf";
  let google: FakeGoogleStorage;
  let googleStorage: GoogleStoredFileStorage;
  let accessToken: string;

  before(async () => {
    google = await startFakeGoogleStorage(0);
  });

  after(() => google.close());

  beforeEach(async () => {
    google.reset();
    googleStorage = new GoogleStoredFileStorage(connectToFakeGoogleStorage(google, privateKey));
    setStoredFileStorageForTesting(googleStorage);
    accessToken = await authenticateAs("MANAGER");
  });

  const requestUpload = (body: object = {}) =>
    post(accessToken, "uploads", { gcsPath, sizeInBytes: 5, labels, ...body });

  const send = async ({ url, headers }: { url: string; headers: Record<string, string> }, body: string) =>
    (await fetch(url, { method: "PUT", headers, body })).status;

  const assertRefused = async (body: object, error: string, status = 400) => {
    const response = await requestUpload(body);

    assert.equal(response.status, status, response.text);
    assert.deepEqual(response.body, { error });
  };

  it("answers with a link of 15 minutes and the headers to send", async () => {
    const earliest = Date.now() + 15 * 60_000;
    const response = await requestUpload();

    assert.equal(response.status, 201, response.text);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.deepEqual(Object.keys(response.body), ["upload"]);
    assert.deepEqual(Object.keys(response.body.upload).sort(), ["expiresAt", "headers", "url"]);

    const { url, headers, expiresAt } = response.body.upload;
    const { pathname, searchParams } = new URL(url);

    assert.equal(pathname, `/${fileBucketName}/${gcsPath}`);
    assert.ok(["899", "900"].includes(searchParams.get("X-Goog-Expires") ?? ""));
    assert.ok(Date.parse(expiresAt) >= earliest && Date.parse(expiresAt) <= Date.now() + 15 * 60_000, expiresAt);
    assert.deepEqual(headers, {
      "content-type": "application/pdf",
      "cache-control": "private, no-store",
      "x-goog-content-length-range": "5,5",
      "x-goog-if-generation-match": "0",
      "x-goog-meta-vedika": packLabels(labels),
    });
  });

  it("stores the labels exactly as they were sent", async () => {
    const sentLabels = { ...labels, originalName: "  a\nb.pdf ", serviceId: "", source: " " };
    const { body } = await requestUpload({ labels: sentLabels });

    assert.equal(await send(body.upload, "hello"), 200);

    const { file } = (await post(accessToken, "details", { gcsPath })).body;
    assert.deepEqual(file.labels, sentLabels);
    assert.equal(file.sizeInBytes, 5);
    assert.equal(file.contentType, "application/pdf");
  });

  for (const [extension, contentType] of Object.entries({
    pdf: "application/pdf",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
    heic: "image/heic",
    heif: "image/heif",
    gif: "image/gif",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    m4a: "audio/mp4",
    mp4: "audio/mp4",
    aac: "audio/aac",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    webm: "audio/webm",
    ogg: "audio/ogg",
    "3gp": "audio/3gpp",
    caf: "audio/x-caf",
    xyz: "application/octet-stream",
    constructor: "application/octet-stream",
  })) {
    it(`gives .${extension} the type ${contentType}`, async () => {
      const response = await requestUpload({ gcsPath: `documents/event-1/files/a.${extension}` });

      assert.equal(response.status, 201, response.text);
      assert.equal(response.body.upload.headers["content-type"], contentType);
    });
  }

  it("lets a retry replace the file that is there", async () => {
    assert.equal(await send((await requestUpload()).body.upload, "first"), 200);
    const { generation, metageneration } = google.getObject(fileBucketName, gcsPath)!;

    const { upload } = (await requestUpload()).body;

    assert.equal(upload.headers["x-goog-if-generation-match"], generation);
    assert.equal(upload.headers["x-goog-if-metageneration-match"], metageneration);
    assert.equal(await send(upload, "again"), 200);
    assert.equal(google.getObject(fileBucketName, gcsPath)?.body.toString(), "again");
  });

  it("doesn't let an upload replace a file that was stored after it was signed", async () => {
    const forNewFile = (await requestUpload()).body.upload;
    google.addObject(fileBucketName, gcsPath, { body: "first" });
    const forFirstFile = (await requestUpload()).body.upload;
    google.addObject(fileBucketName, gcsPath, { body: "other" });

    assert.equal(await send(forNewFile, "hello"), 412);
    assert.equal(await send(forFirstFile, "hello"), 412);
    assert.equal(google.getObject(fileBucketName, gcsPath)?.body.toString(), "other");
  });

  for (const label of ["interactionId", "voiceNoteId"]) {
    it(`signs nothing for a file with ${label}`, async (context) => {
      const signUpload = context.mock.method(googleStorage, "signUpload");
      google.addObject(fileBucketName, voiceNotePath, { metadata: { ...voiceNoteLabels, [label]: "id-1" } });

      await assertRefused({ gcsPath: voiceNotePath, labels: voiceNoteLabels }, boundElsewhereMessage, 409);
      assert.equal(signUpload.mock.callCount(), 0);
    });
  }

  it("replaces a voice note that isn't bound", async () => {
    google.addObject(fileBucketName, voiceNotePath, { metadata: voiceNoteLabels });

    assert.equal((await requestUpload({ gcsPath: voiceNotePath, labels: voiceNoteLabels })).status, 201);
  });

  it("doesn't let an upload replace a voice note that was bound after it was signed", async () => {
    google.addObject(fileBucketName, voiceNotePath, { body: "first", metadata: voiceNoteLabels });
    const { upload } = (await requestUpload({ gcsPath: voiceNotePath, labels: voiceNoteLabels })).body;
    const bound = await post(accessToken, "voice-note-bindings", binding);

    assert.equal(bound.status, 200, bound.text);
    assert.equal(await send(upload, "again"), 412);

    const stored = google.getObject(fileBucketName, voiceNotePath);
    assert.equal(stored?.body.toString(), "first");
    assert.deepEqual(stored.metadata, boundLabels);
  });

  it("answers 409 when the file is deleted while it is bound", async (context) => {
    google.addObject(fileBucketName, voiceNotePath, { metadata: voiceNoteLabels });
    const setLabels = googleStorage.setLabels.bind(googleStorage);
    context.mock.method(googleStorage, "setLabels", async (...input: Parameters<typeof setLabels>) => {
      await googleStorage.remove(voiceNotePath);
      return setLabels(...input);
    });

    const response = await post(accessToken, "voice-note-bindings", binding);

    assert.equal(response.status, 409, response.text);
    assert.deepEqual(response.body, { error: boundElsewhereMessage });
    assert.equal(google.getObject(fileBucketName, voiceNotePath), undefined);
  });

  it("refuses paths that can't be uploaded", async () => {
    await assertRefused({ gcsPath: "call-recordings/incoming/a.mp3" }, "This file can't be changed.");

    for (const path of ["documents/event-1/other/a.pdf", "documents/event-1/a.pdf", "other/a.pdf", undefined]) {
      await assertRefused({ gcsPath: path }, "gcsPath is invalid.");
    }

    assert.deepEqual(google.apiRequests, []);
  });

  it("refuses wrong labels", async () => {
    for (const [wrongLabels, error] of [
      [undefined, "labels must be an object."],
      [["a"], "labels must be an object."],
      [{ ...labels, colour: "red" }, "labels has an unknown name."],
      [{ ...labels, interactionId: "interaction-1" }, "labels has an unknown name."],
      [{ ...labels, voiceNoteId: "voice-note-1" }, "labels has an unknown name."],
      [{ ...labels, vedika: "a" }, "labels has an unknown name."],
      [{ ...labels, firebaseStorageDownloadTokens: "a" }, "labels has an unknown name."],
      [JSON.parse('{"eventBookingId":"event-1","__proto__":"a"}'), "labels has an unknown name."],
      [{ ...labels, serviceId: null }, "serviceId must be a string."],
      [{ ...labels, state: "saved" }, "state must be draft."],
      [{ ...labels, serviceId: 1 }, "serviceId must be a string."],
      [{ ...labels, serviceId: "a".repeat(501) }, "serviceId must be 500 characters or fewer."],
      [{ ...labels, eventBookingId: "event-2" }, "eventBookingId must be the event in gcsPath."],
      [{ ...labels, eventBookingId: " event-1" }, "eventBookingId must be the event in gcsPath."],
      [{ originalName: "a.pdf" }, "eventBookingId must be the event in gcsPath."],
    ]) {
      await assertRefused({ labels: wrongLabels }, error);
    }

    await assertRefused(
      { gcsPath: packagePath, labels: { eventBookingId: "event-1" } },
      "eventBookingId must be the event in gcsPath.",
    );
    assert.deepEqual(google.apiRequests, []);
  });

  it("accepts every known label, up to 6,000 bytes when packed", async () => {
    const longest = "a".repeat(500);
    const knownLabels = {
      ...labels,
      serviceId: longest,
      serviceProviderId: longest,
      interactionType: longest,
      operationId: longest,
      ownerUserId: longest,
      source: "",
      state: "draft",
      // Three bytes each.
      originalName: "ప".repeat(500),
    };
    // 6,000 characters of base64 hold 4,500 bytes.
    const free = 4_500 - Buffer.byteLength(JSON.stringify(knownLabels));
    const fits = { ...knownLabels, source: "a".repeat(free) };

    assert.equal(packLabels(fits).length, 6_000);
    assert.equal((await requestUpload({ labels: fits })).status, 201);
    await assertRefused({ labels: { ...fits, source: "a".repeat(free + 1) } }, "labels are too long.");
  });

  it("accepts 1 byte to 100 MB", async () => {
    for (const sizeInBytes of [1, maxSize]) {
      const response = await requestUpload({ sizeInBytes });

      assert.equal(response.status, 201, response.text);
      assert.equal(
        response.body.upload.headers["x-goog-content-length-range"],
        `${sizeInBytes},${sizeInBytes}`,
      );
    }

    await assertRefused({ sizeInBytes: 0 }, "The file is empty.");
    await assertRefused({ sizeInBytes: maxSize + 1 }, "The file is too large.");

    for (const sizeInBytes of [-1, 1.5, "5", null, undefined]) {
      await assertRefused({ sizeInBytes }, "sizeInBytes must be a non-negative integer.");
    }
  });

  it("checks service package files like the service packages do", async () => {
    const packageFile = { gcsPath: packagePath, labels: { originalName: "Gold.pdf" } };

    assert.equal((await requestUpload({ ...packageFile, sizeInBytes: maxPackageFileSize })).status, 201);
    await assertRefused({ ...packageFile, sizeInBytes: 0 }, "An attachment is empty.");
    await assertRefused(
      { ...packageFile, sizeInBytes: maxPackageFileSize + 1 },
      "Each attachment must be 10 MB or smaller.",
    );
    await assertRefused(
      { ...packageFile, gcsPath: "documents/service-packages/gold.txt" },
      "Attachments must be PDF, JPG, PNG, DOC or DOCX files.",
    );
  });
});

describe("POST /stored-files/voice-note-bindings", () => {
  const bind = async (body: object = {}) =>
    post(await authenticateAs("MANAGER"), "voice-note-bindings", { ...binding, ...body });

  const assertRefused = async (body: object, error: string, status: number) => {
    const response = await bind(body);

    assert.equal(response.status, status, response.text);
    assert.deepEqual(response.body, { error });
  };

  it("adds the two labels and keeps the others", async () => {
    storage.add(voiceNotePath, { labels: { ...voiceNoteLabels, originalName: "నోట్.m4a" }, contentType: "audio/mp4" });

    const response = await bind();

    assert.equal(response.status, 200, response.text);
    assert.deepEqual(response.body, {
      file: {
        gcsPath: voiceNotePath,
        sizeInBytes: 5,
        contentType: "audio/mp4",
        createdAt: "2026-12-29T10:00:00.000Z",
        labels: { ...boundLabels, originalName: "నోట్.m4a" },
      },
    });
    assert.deepEqual(storage.files.get(voiceNotePath)?.labels, response.body.file.labels);
  });

  it("writes them as separate labels", async () => {
    storage.add(voiceNotePath, { labels: voiceNoteLabels });
    const writes: unknown[] = [];
    const setLabels = storage.setLabels.bind(storage);
    storage.setLabels = (path, labels, ifMetageneration) => {
      writes.push([path, labels, ifMetageneration]);
      return setLabels(path, labels, ifMetageneration);
    };

    assert.equal((await bind()).status, 200);
    assert.deepEqual(writes, [
      [voiceNotePath, { interactionId: "interaction-1", voiceNoteId: "voice-note-1" }, "1"],
    ]);
  });

  it("answers the same again without a write", async () => {
    storage.add(voiceNotePath, { labels: boundLabels });

    const response = await bind();

    assert.equal(response.status, 200, response.text);
    assert.deepEqual(response.body.file.labels, boundLabels);
    assert.deepEqual(storage.calls, ["find"]);
  });

  it("refuses a file that is bound to another recording, isn't a voice note or isn't there", async () => {
    storage.add(voiceNotePath, { labels: { ...boundLabels, voiceNoteId: "voice-note-2" } });
    await assertRefused({}, boundElsewhereMessage, 409);

    storage.add(gcsPath, { labels: { eventBookingId: "event-1" } });
    await assertRefused({ gcsPath }, boundElsewhereMessage, 409);

    storage.files.clear();
    await assertRefused({}, boundElsewhereMessage, 409);

    assert.deepEqual(storage.calls, ["find", "find", "find"]);
  });

  it("refuses call recordings and wrong fields", async () => {
    await assertRefused({ gcsPath: "call-recordings/incoming/a.mp3" }, "This file can't be changed.", 400);
    await assertRefused({ gcsPath: "other/a.m4a" }, "gcsPath is invalid.", 400);

    for (const name of ["eventBookingId", "operationId", "interactionId", "voiceNoteId"]) {
      await assertRefused({ [name]: undefined }, `${name} must be a string.`, 400);
      await assertRefused({ [name]: " " }, `${name} is required.`, 400);
      await assertRefused({ [name]: "a".repeat(501) }, `${name} must be 500 characters or fewer.`, 400);
    }

    assert.deepEqual(storage.calls, []);
  });

  it("reads the file again when it changed in between", async () => {
    storage.add(voiceNotePath, { labels: voiceNoteLabels });
    let changes = 0;
    storage.beforeSetLabels = () => {
      if (changes < 3) {
        changes += 1;
        storage.change(voiceNotePath, { labels: { ...voiceNoteLabels, source: `change ${changes}` } });
      }
    };

    const response = await bind();

    assert.equal(response.status, 200, response.text);
    assert.deepEqual(response.body.file.labels, { ...boundLabels, source: "change 3" });
    assert.deepEqual(storage.files.get(voiceNotePath)?.labels, response.body.file.labels);
  });

  it("refuses a file that is deleted in between", async () => {
    storage.add(voiceNotePath, { labels: voiceNoteLabels });
    storage.beforeSetLabels = () => storage.files.clear();

    await assertRefused({}, boundElsewhereMessage, 409);
    assert.deepEqual(storage.calls, ["find", "setLabels", "find"]);
  });

  it("gives up after it read the file again 3 times", async () => {
    storage.add(voiceNotePath, { labels: voiceNoteLabels });
    storage.beforeSetLabels = () => storage.change(voiceNotePath, {});

    await assertRefused({}, boundElsewhereMessage, 409);
    assert.equal(storage.calls.filter((call) => call === "find").length, 4);
    assert.deepEqual(storage.files.get(voiceNotePath)?.labels, voiceNoteLabels);
  });

  for (const [description, voiceNoteId, status] of [
    ["accepts the same binding", "voice-note-1", 200],
    ["never overwrites another binding", "voice-note-2", 409],
  ] as const) {
    it(`${description} that was made in between`, async () => {
      const labels = { ...boundLabels, voiceNoteId };
      storage.add(voiceNotePath, { labels: voiceNoteLabels });
      storage.beforeSetLabels = () => storage.change(voiceNotePath, { labels });

      assert.equal((await bind()).status, status);
      assert.deepEqual(storage.files.get(voiceNotePath)?.labels, labels);
    });
  }
});

describe("POST /stored-files/deletions", () => {
  const remove = async (body: object) => post(await authenticateAs("MANAGER"), "deletions", body);

  it("deletes the file, also when it is already gone", async () => {
    storage.add(gcsPath);
    storage.add(voiceNotePath);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await remove({ gcsPath });

      assert.equal(response.status, 204, response.text);
      assert.equal(response.text, "");
      assert.deepEqual([...storage.files.keys()], [voiceNotePath]);
    }
  });

  it("never deletes a call recording", async () => {
    const recording = "call-recordings/incoming/2026/12/29/call-1.mp3";
    storage.add(recording);

    const response = await remove({ gcsPath: recording });

    assert.equal(response.status, 400);
    assert.deepEqual(response.body, { error: "This file can't be changed." });
    assert.deepEqual([...storage.files.keys()], [recording]);
    assert.deepEqual(storage.calls, []);
  });

  it("deletes a file with a record, unless it is asked to spare it", async () => {
    await prisma.file.create({ data: { gcsPath, extension: "pdf" } });

    for (const field of [{}, { onlyIfUnsaved: false }]) {
      storage.add(gcsPath);
      storage.calls.length = 0;

      assert.equal((await remove({ gcsPath, ...field })).status, 204);
      assert.equal(storage.files.size, 0);
      assert.deepEqual(storage.calls, ["find", "remove"]);
    }
  });

  describe("of a file that is in use", () => {
    const addPayment = async (removedAt: Date | null = null) => {
      await prisma.payment.create({
        data: {
          mode: "UPI",
          amount: "10.00",
          date: new Date("2026-04-12"),
          kind: "CUSTOMER",
          removedAt,
          paymentProofFile: { connectOrCreate: { where: { gcsPath }, create: { gcsPath, extension: "pdf" } } },
          service: {
            create: {
              serviceProvider: { create: { name: "Lights", commissionRate: 10 } },
              eventBooking: {
                create: {
                  mode: "PHONE_IN",
                  bookingStart: new Date("2026-04-20T10:00:00.000Z"),
                  bookingEnd: new Date("2026-04-20T12:00:00.000Z"),
                  customerName: "Priya Sharma",
                  phoneNumber1: "9876543210",
                  eventStatus: { create: { name: "Follow-up" } },
                  eventType: { create: { name: "Wedding" } },
                },
              },
            },
          },
        },
      });
    };
    const addPackage = async () => {
      await prisma.servicePackage.create({
        data: {
          name: "Gold",
          vendorPrice: "1.00",
          customerPrice: "2.00",
          files: { create: { gcsPath, extension: "pdf" } },
          serviceCategoryGrade: {
            create: {
              serviceCategory: { create: { name: "Lighting" } },
              serviceGrade: { create: { name: "A" } },
            },
          },
        },
      });
    };
    const addVoiceNote = async () => {
      await prisma.voiceNote.create({
        data: {
          file: { create: { gcsPath, extension: "m4a" } },
          customerInteraction: {
            create: { interactionType: "WALK_IN", occurredAt: new Date("2026-04-20T10:00:00.000Z") },
          },
        },
      });
    };

    it("keeps the proof of a payment, without an error", async () => {
      storage.add(gcsPath);
      await addPayment();
      const before = await prisma.file.findMany();

      const response = await remove({ gcsPath });

      assert.equal(response.status, 204, response.text);
      assert.deepEqual([...storage.files.keys()], [gcsPath]);
      assert.deepEqual(await prisma.file.findMany(), before);
    });

    for (const [use, addUse] of [
      ["an attachment of a service package", addPackage],
      ["the voice note of an interaction", addVoiceNote],
    ] as const) {
      it(`keeps ${use}`, async () => {
        storage.add(gcsPath);
        await addUse();
        const before = await prisma.file.findMany();

        const response = await remove({ gcsPath });

        assert.equal(response.status, 409, response.text);
        assert.deepEqual(response.body, { error: `This file is ${use}, so it can't be deleted.` });
        assert.deepEqual([...storage.files.keys()], [gcsPath]);
        assert.deepEqual(await prisma.file.findMany(), before);
      });
    }

    it("deletes the proof of a payment that was removed", async () => {
      storage.add(gcsPath);
      await addPayment(new Date("2026-04-13"));

      assert.equal((await remove({ gcsPath })).status, 204);
      assert.equal(storage.files.size, 0);
    });

    it("keeps a file that a payment which is still being saved takes as its proof", async () => {
      storage.add(gcsPath);
      await addPayment(new Date("2026-04-13"));
      const accessToken = await authenticateAs("MANAGER");
      let pending: Promise<Response> | undefined;

      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "File" WHERE "gcsPath" = ${gcsPath} FOR KEY SHARE`;
        await tx.payment.updateMany({ data: { removedAt: null } });
        // Calling then() is what sends it.
        pending = post(accessToken, "deletions", { gcsPath }).then((response) => response);
        await waitForBlockedStatement('SELECT "id" FROM "File"');
      });

      assert.equal((await pending!).status, 204);
      assert.deepEqual([...storage.files.keys()], [gcsPath]);
      assert.equal(await prisma.file.count({ where: { removedAt: null } }), 1);
    });

    it("deletes a saved document and records that it was removed, so that it can't become a proof", async () => {
      storage.add(gcsPath);
      const { id } = await prisma.file.create({ data: { gcsPath, extension: "pdf" } });

      assert.equal((await remove({ gcsPath })).status, 204);
      assert.equal(storage.files.size, 0);
      assert.notEqual((await prisma.file.findUniqueOrThrow({ where: { id } })).removedAt, null);
    });
  });

  it("records nothing for a voice note or a package file without a record, so that its path can be saved", async () => {
    for (const path of [voiceNotePath, "documents/event-1/voice-notes/a.m4a", "documents/service-packages/menu.pdf"]) {
      storage.add(path);

      assert.equal((await remove({ gcsPath: path })).status, 204, path);
    }

    assert.equal(storage.files.size, 0);
    assert.equal(await prisma.file.count(), 0);
  });

  it("refuses onlyIfUnsaved when it isn't true or false", async () => {
    storage.add(gcsPath);

    for (const onlyIfUnsaved of ["true", 1, null, {}]) {
      const response = await remove({ gcsPath, onlyIfUnsaved });

      assert.equal(response.status, 400, response.text);
      assert.deepEqual(response.body, { error: "onlyIfUnsaved must be a boolean." });
    }

    assert.deepEqual(storage.calls, []);
  });

  describe("with onlyIfUnsaved", () => {
    const packagePath = "documents/service-packages/menu.pdf";

    for (const path of [gcsPath, voiceNotePath, packagePath]) {
      it(`deletes ${path} right after its upload when nothing has it, also when it is already gone`, async () => {
        storage.add(path, { createdAt: new Date().toISOString() });

        for (let attempt = 0; attempt < 2; attempt += 1) {
          const response = await remove({ gcsPath: path, onlyIfUnsaved: true });

          assert.equal(response.status, 204, response.text);
          assert.equal(response.text, "");
          assert.equal(storage.files.size, 0);
        }
      });
    }

    it("records nothing for a file that was never there", async () => {
      assert.equal((await remove({ gcsPath, onlyIfUnsaved: true })).status, 204);
      assert.equal(await prisma.file.count(), 0);
    });

    // Recordings, voice notes, package files and payment proofs are all kept through such a record.
    for (const [name, removedAt] of [
      ["a record", null],
      ["the record of a removed document", new Date("2026-12-30T10:00:00.000Z")],
    ] as const) {
      it(`keeps a file with ${name}`, async () => {
        storage.add(gcsPath);
        const row = await prisma.file.create({ data: { gcsPath, extension: "pdf", removedAt } });

        assert.equal((await remove({ gcsPath, onlyIfUnsaved: true })).status, 204);
        assert.deepEqual([...storage.files.keys()], [gcsPath]);
        assert.deepEqual(await prisma.file.findMany(), [row]);
      });
    }

    it("answers 502 when the storage fails", async (context) => {
      context.mock.method(console, "error", () => undefined);
      storage.add(gcsPath);
      storage.failures.set("remove", new Error("no"));

      const response = await remove({ gcsPath, onlyIfUnsaved: true });

      assert.equal(response.status, 502);
      assert.deepEqual(response.body, { error: storageMessage });
    });
  });
});

it("refuses a path outside the areas and a body without one", async () => {
  const accessToken = await authenticateAs("ADMIN");

  for (const route of ["details", "links", "uploads", "voice-note-bindings", "deletions"] as const) {
    for (const body of [{ gcsPath: "other/a.pdf" }, { gcsPath: 1 }, {}]) {
      const response = await post(accessToken, route, body);

      assert.equal(response.status, 400, response.text);
      assert.deepEqual(response.body, { error: "gcsPath is invalid." });
    }

    const response = await post(accessToken, route, []);

    assert.equal(response.status, 400);
    assert.deepEqual(response.body, { error: "body must be an object." });
  }
});

describe("a failure of the storage", () => {
  class SigningError extends Error {}
  class ApiError extends Error {
    constructor(readonly code: unknown) {
      super(`No access to https://storage.example/${gcsPath}`);
    }
  }
  class TokenError extends Error {
    readonly status = 403;
  }

  const documents = { eventBookingId: "event-1", kind: "documents" };
  const upload = { gcsPath, sizeInBytes: 5, labels: { eventBookingId: "event-1" } };

  for (const [operation, error, errorClass, errorCode, send] of [
    ["list", new ApiError(503), "ApiError", 503, (token: string) => list(token, documents)],
    ["find", new ApiError("ECONNRESET"), "ApiError", "ECONNRESET", (token: string) => post(token, "details", { gcsPath })],
    ["find", new TokenError(gcsPath), "TokenError", 403, (token: string) => post(token, "links", { gcsPath })],
    ["find", new ApiError(gcsPath), "ApiError", "unclassified", (token: string) => post(token, "links", { gcsPath })],
    ["signRead", new SigningError(gcsPath), "SigningError", "unclassified", (token: string) => post(token, "links", { gcsPath })],
    ["removeDownloadToken", new ApiError(412), "ApiError", 412, (token: string) => post(token, "links", { gcsPath })],
    ["signUpload", new SigningError(gcsPath), "SigningError", "unclassified", (token: string) => post(token, "uploads", upload)],
    ["setLabels", new ApiError(503), "ApiError", 503, (token: string) => post(token, "voice-note-bindings", binding)],
    ["remove", new ApiError(403), "ApiError", 403, (token: string) => post(token, "deletions", { gcsPath })],
    ["list", gcsPath, "unclassified", "unclassified", (token: string) => list(token, documents)],
  ] as const) {
    it(`answers 502 and logs ${operation}, ${errorClass} and ${errorCode} only`, async (context) => {
      const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
        context.mock.method(console, level, () => undefined),
      );
      storage.add(gcsPath, { hasDownloadToken: true });
      storage.add(voiceNotePath, { labels: voiceNoteLabels });
      storage.failures.set(operation, error);

      const response = await send(await authenticateAs("MANAGER"));

      assert.equal(response.status, 502);
      assert.deepEqual(response.body, { error: storageMessage });
      assert.equal(response.headers["cache-control"], "no-store");
      assert.deepEqual(
        logs.flatMap((log) => log.mock.calls.map((call) => call.arguments)),
        [
          [
            "[stored-files] storage request failed",
            JSON.stringify({ operation, errorClass, errorCode }),
          ],
        ],
      );
    });
  }
});

it("lets only tests replace the storage", (context) => {
  context.after(() => {
    process.env.NODE_ENV = "test";
  });
  process.env.NODE_ENV = "production";

  assert.throws(() => setStoredFileStorageForTesting(storage), /NODE_ENV=test/);
});
