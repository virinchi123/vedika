import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import type { Response } from "supertest";

import type { StaffRole } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import {
  resetStoredFileStorageForTesting,
  setStoredFileStorageForTesting,
} from "../src/stored-file/stored-file.service.js";
import type { StoredFileStorage, StoredObject } from "../src/stored-file/stored-file.storage.js";
import { api, authenticateAs, setupIntegrationTestLifecycle } from "./integration-test-utils.js";

const gcsPath = "documents/event-1/pdfs/menu.pdf";
const storageMessage = "File storage could not be reached.";

class MemoryStorage implements StoredFileStorage {
  readonly files = new Map<string, StoredObject>();
  readonly failures = new Map<keyof StoredFileStorage, unknown>();

  add(path: string, file: Partial<StoredObject> = {}): void {
    this.files.set(path, {
      gcsPath: path,
      sizeInBytes: 5,
      contentType: "application/pdf",
      createdAt: "2026-12-29T10:00:00.000Z",
      labels: {},
      generation: "1",
      metageneration: "1",
      hasDownloadToken: false,
      ...file,
    });
  }

  private failIfAsked(operation: keyof StoredFileStorage): void {
    if (this.failures.has(operation)) {
      throw this.failures.get(operation);
    }
  }

  async list(prefix: string): Promise<StoredObject[]> {
    this.failIfAsked("list");
    return [...this.files.values()].filter((file) => file.gcsPath.startsWith(prefix));
  }

  async find(path: string): Promise<StoredObject | null> {
    this.failIfAsked("find");
    return this.files.get(path) ?? null;
  }

  // The link shows whether the file still had its download token when it was signed.
  async signRead(path: string, expiresAt: Date): Promise<string> {
    this.failIfAsked("signRead");
    const query = new URLSearchParams({
      expiresAt: expiresAt.toISOString(),
      hasDownloadToken: String(this.files.get(path)?.hasDownloadToken),
    });
    return `https://storage.example/${path}?${query}`;
  }

  async signUpload(): Promise<never> {
    throw new Error("Reading files must not sign an upload.");
  }

  async setLabels(): Promise<never> {
    throw new Error("Reading files must not change labels.");
  }

  async removeDownloadToken(path: string): Promise<void> {
    this.failIfAsked("removeDownloadToken");
    const file = this.files.get(path)!;
    this.files.set(path, { ...file, hasDownloadToken: false, metageneration: "2" });
  }

  async remove(): Promise<never> {
    throw new Error("Reading files must not delete one.");
  }
}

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

const post = (accessToken: string | null, route: "details" | "links", body: object) => {
  const request = api.post(`/stored-files/${route}`).send(body);
  return accessToken === null ? request : request.set("Authorization", `Bearer ${accessToken}`);
};

const sendAll = async (accessToken: string | null): Promise<Response[]> => [
  await list(accessToken, { eventBookingId: "event-1", kind: "documents" }),
  await post(accessToken, "details", { gcsPath }),
  await post(accessToken, "links", { gcsPath }),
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
  beforeEach(() => storage.add(gcsPath));

  for (const role of ["ADMIN", "MANAGER", "VIEWER"] satisfies StaffRole[]) {
    it(`lets ${role} read`, async () => {
      assertAll(await sendAll(await authenticateAs(role)), 200);
    });
  }

  for (const [caller, authenticate] of [
    ["a Vendor", authenticateVendor],
    ["someone without a role", () => authenticateAs()],
  ] as const) {
    it(`denies ${caller}`, async () => {
      assertAll(await sendAll(await authenticate()), 403, "You are not authorized to perform this action.");
    });
  }

  it("rejects a caller without a session", async () => {
    assertAll(await sendAll(null), 401, "Invalid or missing access token.");
  });

  it("ends as soon as the role is removed", async () => {
    const accessToken = await authenticateAs("MANAGER");
    assertAll(await sendAll(accessToken), 200);

    await prisma.userRole.deleteMany();

    assertAll(await sendAll(accessToken), 403, "You are not authorized to perform this action.");
  });

  it("ends as soon as the user is deleted", async () => {
    const admin = await authenticateAs("ADMIN");
    const accessToken = await authenticateAs("VIEWER");
    const viewer = await prisma.user.findFirstOrThrow({ where: { roles: { some: { role: "VIEWER" } } } });
    assertAll(await sendAll(accessToken), 200);

    const deletion = await api.delete(`/users/${viewer.id}`).set("Authorization", `Bearer ${admin}`);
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

it("refuses a path outside the areas and a body without one", async () => {
  const accessToken = await authenticateAs("ADMIN");

  for (const route of ["details", "links"] as const) {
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

  for (const [operation, error, errorClass, errorCode, send] of [
    ["list", new ApiError(503), "ApiError", 503, (token: string) => list(token, documents)],
    ["find", new ApiError("ECONNRESET"), "ApiError", "ECONNRESET", (token: string) => post(token, "details", { gcsPath })],
    ["find", new TokenError(gcsPath), "TokenError", 403, (token: string) => post(token, "links", { gcsPath })],
    ["find", new ApiError(gcsPath), "ApiError", "unclassified", (token: string) => post(token, "links", { gcsPath })],
    ["signRead", new SigningError(gcsPath), "SigningError", "unclassified", (token: string) => post(token, "links", { gcsPath })],
    ["removeDownloadToken", new ApiError(412), "ApiError", 412, (token: string) => post(token, "links", { gcsPath })],
    ["list", gcsPath, "unclassified", "unclassified", (token: string) => list(token, documents)],
  ] as const) {
    it(`answers 502 and logs ${operation}, ${errorClass} and ${errorCode} only`, async (context) => {
      const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
        context.mock.method(console, level, () => undefined),
      );
      storage.add(gcsPath, { hasDownloadToken: true });
      storage.failures.set(operation, error);

      const response = await send(await authenticateAs("VIEWER"));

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
