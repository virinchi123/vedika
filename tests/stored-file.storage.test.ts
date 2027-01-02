import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";

import { getFileBucketName } from "../src/config/storage.js";
import { packLabels } from "../src/stored-file/stored-file.labels.js";
import { GoogleStoredFileStorage } from "../src/stored-file/stored-file.storage.js";
import { connectToFakeGoogleStorage, startFakeGoogleStorage, type FakeGoogleStorage } from "./fake-google-storage.js";

const fileBucketName = getFileBucketName();
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const gcsPath = "documents/event-1/pdfs/file-1.pdf";
const minutesFromNow = (minutes: number): Date => new Date(Date.now() + minutes * 60_000);

const isSigned = (signedUrl: string, method: string, headers: Record<string, string> = {}): boolean => {
  const url = new URL(signedUrl);
  const signature = url.searchParams.get("X-Goog-Signature") ?? "";
  const date = url.searchParams.get("X-Goog-Date") ?? "";
  const query = [...url.searchParams]
    .filter(([name]) => name !== "X-Goog-Signature")
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .sort()
    .join("&");
  const signedHeaders = Object.entries({ ...headers, host: url.hostname }).sort(([a], [b]) => (a < b ? -1 : 1));
  const request = [
    method,
    url.pathname,
    query,
    ...signedHeaders.map(([name, value]) => `${name}:${value}`),
    "",
    signedHeaders.map(([name]) => name).join(";"),
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const signed = [
    "GOOG4-RSA-SHA256",
    date,
    `${date.slice(0, 8)}/auto/storage/goog4_request`,
    createHash("sha256").update(request).digest("hex"),
  ].join("\n");

  return verify("sha256", Buffer.from(signed), publicKey, Buffer.from(signature, "hex"));
};

describe("Google stored file storage", () => {
  let google: FakeGoogleStorage;
  let storage: GoogleStoredFileStorage;

  before(async () => {
    google = await startFakeGoogleStorage(0);
  });

  after(() => google.close());

  beforeEach(() => {
    google.reset();
    storage = new GoogleStoredFileStorage(connectToFakeGoogleStorage(google, privateKey));
  });

  const upload = (input: Partial<Parameters<GoogleStoredFileStorage["signUpload"]>[0]> = {}) =>
    storage.signUpload({
      gcsPath,
      contentType: "application/pdf",
      sizeInBytes: 5,
      labels: { originalName: "పెళ్లి.pdf" },
      replaces: null,
      expiresAt: minutesFromNow(15),
      ...input,
    });

  describe("list", () => {
    it("reads every page and sends no request per file", async () => {
      for (let index = 0; index < 2_001; index += 1) {
        google.addObject(fileBucketName, `documents/event-1/pdfs/${index}.pdf`);
      }
      google.addObject(fileBucketName, "documents/event-10/pdfs/other.pdf");

      const files = await storage.list("documents/event-1/");

      assert.equal(new Set(files.map((file) => file.gcsPath)).size, 2_001);
      assert.ok(files.every((file) => file.gcsPath.startsWith("documents/event-1/")));
      assert.equal(google.apiRequests.length, 3);
    });

    it("describes each file", async () => {
      const object = google.addObject(fileBucketName, gcsPath, {
        body: "hello",
        contentType: "application/pdf",
        metadata: { vedika: packLabels({ originalName: "పెళ్లి.pdf" }), firebaseStorageDownloadTokens: "token" },
      });

      assert.deepEqual(await storage.list("documents/event-1/"), [
        {
          gcsPath,
          sizeInBytes: 5,
          contentType: "application/pdf",
          createdAt: object.timeCreated,
          labels: { originalName: "పెళ్లి.pdf" },
          generation: object.generation,
          metageneration: "1",
          hasDownloadToken: true,
        },
      ]);
    });

    it("returns nothing when no file matches", async () => {
      assert.deepEqual(await storage.list("documents/event-1/"), []);
    });
  });

  describe("find", () => {
    it("describes one file", async () => {
      const object = google.addObject(fileBucketName, gcsPath, { metadata: { originalName: "Menu.pdf" } });

      assert.deepEqual(await storage.find(gcsPath), {
        gcsPath,
        sizeInBytes: 0,
        contentType: null,
        createdAt: object.timeCreated,
        labels: { originalName: "Menu.pdf" },
        generation: object.generation,
        metageneration: "1",
        hasDownloadToken: false,
      });
    });

    it("returns null for a file that isn't there", async () => {
      assert.equal(await storage.find(gcsPath), null);
    });

    for (const statusCode of [403, 500]) {
      it(`fails when Google answers ${statusCode}`, async () => {
        google.addObject(fileBucketName, gcsPath);
        google.failNextApiRequest(statusCode);

        await assert.rejects(storage.find(gcsPath), { code: statusCode });
      });
    }
  });

  describe("signRead", () => {
    it("signs a version 4 link that ends at the given time", async () => {
      const link = await storage.signRead(gcsPath, minutesFromNow(10));
      const { pathname, searchParams } = new URL(link);

      assert.equal(pathname, `/${fileBucketName}/${gcsPath}`);
      assert.equal(searchParams.get("X-Goog-Algorithm"), "GOOG4-RSA-SHA256");
      assert.ok(["599", "600"].includes(searchParams.get("X-Goog-Expires") ?? ""));
      assert.ok(isSigned(link, "GET"));
      assert.deepEqual(google.apiRequests, []);
    });

    it("opens the file, whole or in parts", async () => {
      google.addObject(fileBucketName, gcsPath, { body: "0123456789", contentType: "application/pdf" });
      const link = await storage.signRead(gcsPath, minutesFromNow(10));
      const read = async (range?: string) => {
        const response = await fetch(link, range === undefined ? {} : { headers: { range } });
        return [response.status, response.headers.get("content-range"), await response.text()];
      };

      assert.deepEqual(await read(), [200, null, "0123456789"]);
      assert.deepEqual(await read("bytes=4-"), [206, "bytes 4-9/10", "456789"]);
      assert.deepEqual(await read("bytes=2-3"), [206, "bytes 2-3/10", "23"]);
      assert.deepEqual(await read("bytes=-2"), [206, "bytes 8-9/10", "89"]);
    });
  });

  describe("signUpload", () => {
    it("signs the headers it returns", async () => {
      const { url, headers } = await upload();
      const { searchParams } = new URL(url);

      assert.deepEqual(headers, {
        "content-type": "application/pdf",
        "cache-control": "private, no-store",
        "x-goog-content-length-range": "5,5",
        "x-goog-if-generation-match": "0",
        "x-goog-meta-vedika": packLabels({ originalName: "పెళ్లి.pdf" }),
      });
      assert.deepEqual(
        searchParams.get("X-Goog-SignedHeaders")?.split(";"),
        [...Object.keys(headers), "host"].sort(),
      );
      assert.equal(searchParams.get("X-Goog-Algorithm"), "GOOG4-RSA-SHA256");
      assert.ok(["899", "900"].includes(searchParams.get("X-Goog-Expires") ?? ""));
      assert.ok(isSigned(url, "PUT", headers));
      assert.ok(!isSigned(url, "PUT", { ...headers, "x-goog-content-length-range": "5,6" }));
    });

    it("stores a new file with its labels", async () => {
      const { url, headers } = await upload();
      const response = await fetch(url, { method: "PUT", headers, body: "hello" });
      const file = await storage.find(gcsPath);

      assert.equal(response.status, 200);
      assert.equal(file?.sizeInBytes, 5);
      assert.equal(file.contentType, "application/pdf");
      assert.deepEqual(file.labels, { originalName: "పెళ్లి.pdf" });
      assert.equal(google.getObject(fileBucketName, gcsPath)?.cacheControl, "private, no-store");
    });

    it("replaces only the file it was signed for", async () => {
      const { generation, metageneration } = google.addObject(fileBucketName, gcsPath, {
        body: "older",
        metageneration: "3",
      });
      const { url, headers } = await upload({ replaces: { generation, metageneration } });
      const send = async () => (await fetch(url, { method: "PUT", headers, body: "hello" })).status;

      assert.equal(headers["x-goog-if-generation-match"], generation);
      assert.equal(headers["x-goog-if-metageneration-match"], "3");
      assert.ok(isSigned(url, "PUT", headers));
      assert.equal(await send(), 200);
      assert.equal(await send(), 412);
    });

    it("doesn't replace a file whose labels changed after it was signed", async () => {
      const { generation, metageneration } = google.addObject(fileBucketName, gcsPath, { body: "older" });
      const { url, headers } = await upload({ replaces: { generation, metageneration } });
      await storage.setLabels(gcsPath, { interactionId: "interaction-1" }, metageneration);

      assert.equal((await fetch(url, { method: "PUT", headers, body: "hello" })).status, 412);
      assert.deepEqual((await storage.find(gcsPath))?.labels, { interactionId: "interaction-1" });
    });

    it("refuses an upload that leaves out a signed header", async () => {
      const { url, headers } = await upload();
      const { "x-goog-if-generation-match": _, ...others } = headers;

      assert.equal((await fetch(url, { method: "PUT", headers: others, body: "hello" })).status, 403);
      assert.equal(await storage.find(gcsPath), null);
    });
  });

  describe("setLabels", () => {
    it("adds labels to a file that wasn't changed", async () => {
      google.addObject(fileBucketName, gcsPath, {
        metadata: { vedika: packLabels({ originalName: "note.m4a", eventBookingId: "walk-in" }) },
      });

      assert.equal(await storage.setLabels(gcsPath, { eventBookingId: "event-1" }, "1"), "saved");
      assert.equal(google.apiRequests[0]?.url.searchParams.get("ifMetagenerationMatch"), "1");

      const file = await storage.find(gcsPath);
      assert.deepEqual(file?.labels, { originalName: "note.m4a", eventBookingId: "event-1" });
      assert.equal(file.metageneration, "2");
    });

    it("saves nothing when the file was changed meanwhile", async () => {
      google.addObject(fileBucketName, gcsPath, { metageneration: "2" });

      assert.equal(await storage.setLabels(gcsPath, { eventBookingId: "event-1" }, "1"), "changed meanwhile");
      assert.deepEqual((await storage.find(gcsPath))?.labels, {});
    });

    it("saves nothing when the file is gone", async () => {
      assert.equal(await storage.setLabels(gcsPath, { eventBookingId: "event-1" }, "1"), "changed meanwhile");
      assert.equal(google.getObject(fileBucketName, gcsPath), undefined);
    });

    it("fails when Google refuses", async () => {
      google.addObject(fileBucketName, gcsPath);
      google.failNextApiRequest(403);

      await assert.rejects(storage.setLabels(gcsPath, { eventBookingId: "event-1" }, "1"), { code: 403 });
    });
  });

  it("removes only the download token", async () => {
    google.addObject(fileBucketName, gcsPath, {
      metadata: { originalName: "Menu.pdf", firebaseStorageDownloadTokens: "token" },
    });

    await storage.removeDownloadToken(gcsPath);

    assert.equal(google.apiRequests[0]?.body, '{"metadata":{"firebaseStorageDownloadTokens":null}}');
    const file = await storage.find(gcsPath);
    assert.equal(file?.hasDownloadToken, false);
    assert.deepEqual(file.labels, { originalName: "Menu.pdf" });
  });

  describe("remove", () => {
    it("deletes a file, also when it is already gone", async () => {
      google.addObject(fileBucketName, gcsPath);

      await storage.remove(gcsPath);
      assert.equal(google.getObject(fileBucketName, gcsPath), undefined);
      await storage.remove(gcsPath);
    });

    it("keeps a file that was replaced or got other labels since", async () => {
      google.addObject(fileBucketName, gcsPath);
      const replaced = await storage.find(gcsPath);
      google.addObject(fileBucketName, gcsPath);
      const relabelled = await storage.find(gcsPath);
      await storage.setLabels(gcsPath, { state: "draft" }, relabelled!.metageneration);

      for (const version of [replaced!, relabelled!]) {
        await assert.rejects(storage.remove(gcsPath, version), { code: 412 });
      }

      await storage.remove(gcsPath, (await storage.find(gcsPath))!);
      assert.equal(google.getObject(fileBucketName, gcsPath), undefined);
      await storage.remove(gcsPath, relabelled!);
    });

    it("fails when Google refuses", async () => {
      google.addObject(fileBucketName, gcsPath);
      google.failNextApiRequest(403);

      await assert.rejects(storage.remove(gcsPath), { code: 403 });
    });
  });

  it("still repeats a failed request after overlapping changes", async (t) => {
    const emulatorHost = process.env.STORAGE_EMULATOR_HOST;
    t.after(() => {
      if (emulatorHost === undefined) {
        delete process.env.STORAGE_EMULATOR_HOST;
      } else {
        process.env.STORAGE_EMULATOR_HOST = emulatorHost;
      }
    });
    // Sends the client that the server makes for itself, with its own retry settings, to the fake.
    process.env.STORAGE_EMULATOR_HOST = google.url;
    const serverStorage = new GoogleStoredFileStorage();
    google.addObject(fileBucketName, gcsPath, { metadata: { firebaseStorageDownloadTokens: "token" } });

    await Promise.all([serverStorage.removeDownloadToken(gcsPath), serverStorage.removeDownloadToken(gcsPath)]);
    google.failNextApiRequest(503);

    assert.equal((await serverStorage.find(gcsPath))?.hasDownloadToken, false);
    assert.deepEqual(
      google.apiRequests.map(({ method }) => method),
      ["PATCH", "PATCH", "GET", "GET"],
    );
  });
});
