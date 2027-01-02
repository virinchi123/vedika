import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import { isHttpError } from "../src/auth/http-error.js";
import { databaseConfig } from "../src/config/database.js";
import { getFileBucketName } from "../src/config/storage.js";
import type { Prisma } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import {
  keepStoredFile,
  resetStoredFileStorageForTesting,
  setStoredFileStorageForTesting,
} from "../src/stored-file/stored-file.service.js";
import { deleteUnusedFiles, findUnusedFiles } from "../src/stored-file/unused-files.js";
import { createEventBooking } from "./event-test-utils.js";
import { startFakeGoogleStorage, type FakeGoogleStorage } from "./fake-google-storage.js";
import { setupIntegrationTestLifecycle, waitForBlockedStatement } from "./integration-test-utils.js";
import { MemoryStorage } from "./memory-storage.js";

const fileBucketName = getFileBucketName();

setupIntegrationTestLifecycle();

const removedAt = new Date("2026-12-20T10:00:00.000Z");
const longAgo = "2026-12-01T10:00:00.000Z";
const draft = { state: "draft" };
const documentPath = (name: string): string => `documents/event-1/pdfs/${name}.pdf`;
const packagePath = (name: string): string => `documents/service-packages/${name}.pdf`;

const addRecord = async (gcsPath: string, data: Partial<Prisma.FileUncheckedCreateInput> = {}): Promise<string> =>
  (await prisma.file.create({ data: { gcsPath, extension: "pdf", ...data } })).id;

const addPayment = async (paymentProofFileId: string, paymentRemovedAt: Date | null): Promise<void> => {
  await prisma.payment.create({
    data: {
      mode: "UPI",
      amount: "10.00",
      date: new Date("2026-12-12"),
      kind: "CUSTOMER",
      removedAt: paymentRemovedAt,
      paymentProofFile: { connect: { id: paymentProofFileId } },
      service: {
        create: {
          serviceProvider: { create: { name: `Vendor ${crypto.randomUUID()}`, commissionRate: 10 } },
          eventBooking: { connect: { id: await createEventBooking("PURSUIT") } },
        },
      },
    },
  });
};

describe("unused files", () => {
  let storage: MemoryStorage;

  const addObject = (path: string, labels: Record<string, string> = {}, createdAt = longAgo): void =>
    storage.add(path, { labels, createdAt });
  const readPaths = (): string[] => [...storage.files.keys()].sort();

  beforeEach(() => {
    storage = new MemoryStorage();
    setStoredFileStorageForTesting(storage);
  });

  afterEach(resetStoredFileStorageForTesting);

  it("are removed documents that are still stored, and nothing with a use", async () => {
    const paths = ["removed", "listed", "proof", "old-proof", "package", "call", "note"].map(documentPath);
    const [removed, listed, proof, oldProof, ofPackage, ofCall, ofNote] = paths as [string, ...string[]] & string[];
    paths.forEach((path) => addObject(path));
    addObject("walk-ins/event-1/note-1.m4a");
    addObject("documents/event-1/voice-notes/note-2.m4a");

    const removedId = await addRecord(removed!, { removedAt });
    await addRecord(documentPath("gone"), { removedAt });
    await addRecord(listed!);
    await addPayment(await addRecord(proof!, { removedAt }), null);
    await addPayment(await addRecord(oldProof!, { removedAt }), removedAt);
    await addRecord("walk-ins/event-1/note-1.m4a", { removedAt });
    await addRecord("documents/event-1/voice-notes/note-2.m4a", { removedAt });
    await prisma.servicePackage.create({
      data: {
        name: "Gold",
        vendorPrice: "1.00",
        customerPrice: "2.00",
        files: { create: { gcsPath: ofPackage!, extension: "pdf", removedAt } },
        serviceCategoryGrade: {
          create: { serviceCategory: { create: { name: "Lighting" } }, serviceGrade: { create: { name: "A" } } },
        },
      },
    });
    await prisma.callRecord.create({
      data: {
        id: "call-1",
        occurredAt: removedAt,
        callerNumber: "9876543210",
        receiverNumber: "9876543211",
        fileId: await addRecord(ofCall!, { removedAt }),
      },
    });
    await prisma.voiceNote.create({
      data: {
        file: { create: { gcsPath: ofNote!, extension: "m4a", removedAt } },
        customerInteraction: { create: { interactionType: "WALK_IN", occurredAt: removedAt } },
      },
    });
    const pathsBefore = readPaths();

    const unused = await findUnusedFiles();

    assert.deepEqual(unused, { removed: [{ id: removedId, gcsPath: removed }], unsavedPaths: [] });
    assert.deepEqual(readPaths(), pathsBefore);
    assert.deepEqual(storage.calls, ["list"]);

    assert.deepEqual(await deleteUnusedFiles(unused), { failed: 0 });
    assert.deepEqual(readPaths(), pathsBefore.filter((path) => path !== removed));
    assert.deepEqual(await findUnusedFiles(), { removed: [], unsavedPaths: [] });
  });

  it("are uploads older than a day that were never saved", async () => {
    const unsaved = [documentPath("draft"), packagePath("unsaved")];
    const today = new Date().toISOString();
    addObject(unsaved[0]!, draft);
    addObject(unsaved[1]!);
    addObject(documentPath("new-draft"), draft, today);
    addObject(packagePath("new"), {}, today);
    addObject(documentPath("saved-draft"), draft);
    addObject(packagePath("saved"));
    // Older documents have no record and are listed all the same.
    addObject(documentPath("old"));
    addObject("walk-ins/event-1/note-1.m4a", draft);
    addObject("call-recordings/incoming/2026/12/01/call-1.mp3", draft);
    addObject("documents/service-packages/");
    await addRecord(documentPath("saved-draft"));
    await addRecord(packagePath("saved"));
    const pathsBefore = readPaths();

    const unused = await findUnusedFiles();

    assert.deepEqual(unused, { removed: [], unsavedPaths: unsaved });
    assert.deepEqual(readPaths(), pathsBefore);
    assert.equal(await prisma.file.count(), 2);

    assert.deepEqual(await deleteUnusedFiles(unused), { failed: 0 });
    assert.deepEqual(readPaths(), pathsBefore.filter((path) => !unsaved.includes(path)));
    // Nothing can be saved with these paths any more.
    assert.equal(await prisma.file.count({ where: { gcsPath: { in: unsaved }, removedAt: { not: null } } }), 2);
  });

  it("aren't those of a deleted event", async () => {
    const eventBookingId = await createEventBooking("PURSUIT");
    addObject(documentPath("menu"), draft);
    await addRecord(documentPath("menu"), { eventBookingId });
    await prisma.eventBooking.delete({ where: { id: eventBookingId } });

    assert.deepEqual(await findUnusedFiles(), { removed: [], unsavedPaths: [] });
  });

  it("are found again after the storage failed, and don't stop the others", async (context) => {
    const errors = context.mock.method(console, "error", () => undefined);
    const paths = [documentPath("removed"), documentPath("draft"), packagePath("unsaved")];
    addObject(paths[0]!);
    addObject(paths[1]!, draft);
    addObject(paths[2]!);
    await addRecord(paths[0]!, { removedAt });
    storage.failures.set("remove", new Error("no"));

    assert.deepEqual(await deleteUnusedFiles(await findUnusedFiles()), { failed: 3 });
    assert.equal(errors.mock.callCount(), 3);
    assert.deepEqual(readPaths(), [...paths].sort());

    storage.failures.clear();
    // The attempt recorded the two others as removed.
    const unused = await findUnusedFiles();
    assert.deepEqual(unused.removed.map(({ gcsPath }) => gcsPath).sort(), [...paths].sort());
    assert.deepEqual(unused.unsavedPaths, []);
    assert.deepEqual(await deleteUnusedFiles(unused), { failed: 0 });
    assert.deepEqual(readPaths(), []);
  });

  it("end the run when the database fails", async () => {
    // PostgreSQL refuses this character.
    const gcsPath = documentPath("\0");
    addObject(gcsPath);
    addObject(documentPath("draft"), draft);

    await assert.rejects(
      deleteUnusedFiles({ removed: [{ id: "file-1", gcsPath }], unsavedPaths: [documentPath("draft")] }),
      (error) => !isHttpError(error),
    );
    assert.equal(storage.files.size, 2);
  });

  describe("that are needed again", () => {
    const path = documentPath("removed");
    const bringBack = { where: { gcsPath: path }, data: { removedAt: null } };

    beforeEach(async () => {
      addObject(path);
      await addRecord(path, { removedAt });
    });

    it("stay when the document is brought back after they were found", async () => {
      const unused = await findUnusedFiles();
      await prisma.file.update(bringBack);

      assert.deepEqual(await deleteUnusedFiles(unused), { failed: 0 });
      assert.deepEqual(readPaths(), [path]);
    });

    it("stay when a request is just bringing the document back", async () => {
      const unused = await findUnusedFiles();
      let pending: ReturnType<typeof deleteUnusedFiles> | undefined;

      await prisma.$transaction(async (tx) => {
        await tx.file.update(bringBack);
        pending = deleteUnusedFiles(unused);
        await waitForBlockedStatement('SELECT "id" FROM "File"');
      });

      assert.deepEqual(await pending, { failed: 0 });
      assert.deepEqual(readPaths(), [path]);
    });

    it("stay when the document was kept for that and its record follows", async () => {
      const unused = await findUnusedFiles();
      assert.equal(await keepStoredFile(path), true);

      assert.deepEqual(await deleteUnusedFiles(unused), { failed: 0 });
      assert.deepEqual(readPaths(), [path]);
      assert.deepEqual((await findUnusedFiles()).removed, []);
    });

    it("stay when the document is kept just before the deletion", async () => {
      const unused = await findUnusedFiles();
      storage.beforeRemove = async () => {
        await keepStoredFile(path);
      };

      assert.deepEqual(await deleteUnusedFiles(unused), { failed: 0 });
      assert.deepEqual(readPaths(), [path]);
    });

    it("stay when the file was just uploaded again", async () => {
      const unused = await findUnusedFiles();
      addObject(path, {}, new Date().toISOString());

      assert.deepEqual(await deleteUnusedFiles(unused), { failed: 0 });
      assert.deepEqual(readPaths(), [path]);
    });

    for (const [name, uploadPath, labels] of [
      ["draft", documentPath("draft"), draft],
      ["package upload", packagePath("unsaved"), {}],
    ] as const) {
      it(`stay when a ${name} was just uploaded again, and can still be saved`, async () => {
        addObject(uploadPath, labels);
        const unused = await findUnusedFiles();
        assert.deepEqual(unused.unsavedPaths, [uploadPath]);
        addObject(uploadPath, labels, new Date().toISOString());

        assert.deepEqual(await deleteUnusedFiles({ ...unused, removed: [] }), { failed: 0 });
        assert.deepEqual(readPaths(), [path, uploadPath].sort());
        assert.equal(await prisma.file.count({ where: { gcsPath: uploadPath } }), 0);
      });
    }

    it("stay when an upload is saved after they were found", async () => {
      const draftPath = documentPath("draft");
      addObject(draftPath, draft);
      const unused = await findUnusedFiles();
      assert.deepEqual(unused.unsavedPaths, [draftPath]);
      await addRecord(draftPath);

      await deleteUnusedFiles(unused);
      assert.deepEqual(readPaths(), [draftPath]);
      assert.equal(await prisma.file.count({ where: { removedAt: null } }), 1);
    });
  });
});

describe("the remove-unused-files command", () => {
  let google: FakeGoogleStorage;
  let removedId: string;
  const removedPath = documentPath("9876543210");

  before(async () => {
    google = await startFakeGoogleStorage(0);
  });

  after(() => google.close());

  beforeEach(async () => {
    google.reset();
    for (const [path, metadata] of [
      [removedPath, {}],
      [documentPath("draft"), draft],
      [packagePath("unsaved"), {}],
      [documentPath("old"), {}],
    ] as const) {
      google.addObject(fileBucketName, path, { metadata, timeCreated: longAgo });
    }
    removedId = await addRecord(removedPath, { removedAt });
  });

  const readPaths = () =>
    [removedPath, documentPath("draft"), packagePath("unsaved"), documentPath("old")].filter(
      (path) => google.getObject(fileBucketName, path) !== undefined,
    );

  // Runs as in production, against this test's own database. Without --no-deprecation, stderr would also have a warning
  // about how Prisma's adapter reads relations in a transaction.
  const runCommand = (
    args: string[] = [],
    environment: Record<string, string> = {},
  ): Promise<{ status: unknown; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        ["--no-deprecation", "--import", "tsx", "src/commands/remove-unused-files.ts", ...args],
        {
          cwd: new URL("..", import.meta.url),
          timeout: 20_000,
          env: {
            PATH: process.env.PATH,
            NODE_ENV: "production",
            DATABASE_URL: databaseConfig.connectionUrl,
            JWT_SECRET: "unused-jwt-secret",
            FILE_BUCKET_NAME: fileBucketName,
            STORAGE_EMULATOR_HOST: google.url,
            // Nothing listens there, so no request can leave this computer.
            HTTP_PROXY: "http://127.0.0.1:9",
            HTTPS_PROXY: "http://127.0.0.1:9",
            NO_PROXY: "127.0.0.1",
            ...environment,
          },
        },
        (error, stdout, stderr) => resolve({ status: error === null ? 0 : (error.code ?? error.signal), stdout, stderr }),
      );
    });

  const readReport = () => [
    "Removed documents that are still stored: 1.",
    `File ${removedId}`,
    "Uploads that were never saved: 2.",
  ];

  it("only reports without --confirm, with ids and never paths", async () => {
    assert.deepEqual(await runCommand(), {
      status: 0,
      stdout: [...readReport(), "Nothing is deleted. Run it again with --confirm to delete these files.", ""].join("\n"),
      stderr: "",
    });
    assert.equal(readPaths().length, 4);
    assert.ok(google.apiRequests.every(({ method }) => method === "GET"));
    assert.equal(await prisma.file.count(), 1);
  });

  it("deletes them with --confirm, and then finds none", async () => {
    assert.deepEqual(await runCommand(["--confirm"]), {
      status: 0,
      stdout: [...readReport(), "Deletions that failed: 0.", ""].join("\n"),
      stderr: "",
    });
    assert.deepEqual(readPaths(), [documentPath("old")]);

    assert.deepEqual(await runCommand(), {
      status: 0,
      stdout: "Removed documents that are still stored: 0.\nUploads that were never saved: 0.\n",
      stderr: "",
    });
  });

  it("ends with code 1 when a deletion failed, and goes on with the others", async () => {
    google.failNextApiRequest(403, "DELETE");

    const { status, stdout, stderr } = await runCommand(["--confirm"]);

    assert.equal(status, 1);
    assert.equal(stdout, [...readReport(), "Deletions that failed: 1.", ""].join("\n"));
    assert.match(stderr, /^\[stored-files\] storage request failed \{"operation":"remove",[^\n]*"errorCode":403\}\n$/);
    assert.deepEqual(readPaths(), [removedPath, documentPath("old")]);
  });

  it("deletes nothing when the files can't be listed", async () => {
    google.failNextApiRequest(403);

    const { status, stdout, stderr } = await runCommand(["--confirm"]);

    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /\nFile storage could not be reached\.\n$/);
    assert.equal(readPaths().length, 4);
  });

  it("deletes nothing outside production without the name of the storage", async () => {
    const { status, stdout, stderr } = await runCommand(["--confirm"], { NODE_ENV: "development", FILE_BUCKET_NAME: "" });

    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /"errorCode":"ERR_FILE_BUCKET_NAME_NOT_SET"/);
    assert.deepEqual(google.apiRequests, []);
    assert.equal(readPaths().length, 4);
  });

  it("refuses any other argument, and settings that are missing", async () => {
    for (const args of [["--apply"], ["confirm"], ["--confirm", "--confirm"]]) {
      assert.deepEqual(await runCommand(args), { status: 1, stdout: "", stderr: "Use: [--confirm].\n" }, args.join(" "));
    }

    const { status, stderr } = await runCommand(["--confirm"], { DATABASE_URL: "" });
    assert.equal(status, 1);
    assert.match(stderr, /^Check DATABASE_URL and the other settings: /);
    assert.deepEqual(google.apiRequests, []);
  });
});
