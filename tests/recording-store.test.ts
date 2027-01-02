import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough, Readable } from "node:stream";
import { after, before, beforeEach, describe, it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { CRC32C } from "@google-cloud/storage";

import { GoogleCloudCallRecordStorage } from "../src/call-record/call-record-storage.js";
import { getFileBucketName } from "../src/config/storage.js";
import { GoogleRecordingStore } from "../src/recording-fetch/recording-store.js";
import { connectToFakeGoogleStorage, startFakeGoogleStorage, type FakeGoogleStorage } from "./fake-google-storage.js";

const fileBucketName = getFileBucketName();
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const path = "call-recordings/incoming/2026/12/29/call-1__9876500001__9876500002.mp3";
const recordedAt = new Date("2026-12-29T08:15:15.852Z");
const megabyte = 1024 * 1024;

/** Makes the store use the client that the server makes for itself, but with this address. */
const sendServerClientTo = (t: TestContext, url: string): void => {
  const emulatorHost = process.env.STORAGE_EMULATOR_HOST;
  t.after(() => {
    if (emulatorHost === undefined) {
      delete process.env.STORAGE_EMULATOR_HOST;
    } else {
      process.env.STORAGE_EMULATOR_HOST = emulatorHost;
    }
  });
  process.env.STORAGE_EMULATOR_HOST = url;
};

describe("Google recording store", () => {
  let google: FakeGoogleStorage;
  let store: GoogleRecordingStore;

  before(async () => {
    google = await startFakeGoogleStorage(0);
  });

  after(() => google.close());

  beforeEach(() => {
    google.reset();
    store = new GoogleRecordingStore(connectToFakeGoogleStorage(google, privateKey));
  });

  const save = (input: Partial<Parameters<GoogleRecordingStore["save"]>[0]> = {}, to = store) =>
    to.save({
      path,
      recordedAt,
      durationMs: 75_250,
      contentType: "audio/mpeg",
      audio: Readable.from([Buffer.from("audio")]),
      signal: new AbortController().signal,
      ...input,
    });

  const getUploads = () => google.apiRequests.filter(({ method }) => method === "POST");

  /** A later upload arrives in full, so an earlier one that had been ended would be there too. */
  const assertNotStored = async (): Promise<void> => {
    const laterPath = "call-recordings/incoming/2026/12/29/later.mp3";
    assert.equal(await save({ path: laterPath }), "saved");
    assert.deepEqual(
      getUploads().map(({ url }) => url.searchParams.get("name")),
      [laterPath],
    );
    assert.equal(google.getObject(fileBucketName, path), undefined);
  };

  it("stores the audio unchanged, as a private file", async () => {
    const audio = Buffer.from(Array.from({ length: 200_000 }, (_, index) => (index * 7) % 256));

    assert.equal(await save({ audio: Readable.from([audio.subarray(0, 70_001), audio.subarray(70_001)]) }), "saved");

    const file = google.getObject(fileBucketName, path);
    assert.ok(file);
    assert.ok(file.body.equals(audio));
    assert.equal(file.contentType, "audio/mpeg");
    assert.equal(file.cacheControl, "private, no-store");
    assert.deepEqual(file.metadata, { recordedAt: "2026-12-29T08:15:15.852Z", durationMs: "75250" });
  });

  it("writes no length when it isn't known", async () => {
    await save({ durationMs: null });

    assert.deepEqual(google.getObject(fileBucketName, path)?.metadata, { recordedAt: "2026-12-29T08:15:15.852Z" });
  });

  it("writes the time and the length of the call where the import reads it", async () => {
    await save();

    const listing = new GoogleCloudCallRecordStorage(connectToFakeGoogleStorage(google, privateKey));
    const found = [];

    for await (const object of listing.listObjects("call-recordings/")) {
      found.push([object.path, object.recordedAt, object.durationMs]);
    }

    assert.deepEqual(found, [[path, "2026-12-29T08:15:15.852Z", 75_250]]);
  });

  it("leaves a file alone that is there already", async () => {
    const { generation } = google.addObject(fileBucketName, path, { body: "older", contentType: "audio/wav" });

    assert.equal(await save(), "already there");

    const file = google.getObject(fileBucketName, path);
    assert.equal(file?.body.toString(), "older");
    assert.equal(file.contentType, "audio/wav");
    assert.equal(file.generation, generation);
  });

  it("leaves a file alone that is there already when the upload fails another way", async () => {
    google.addObject(fileBucketName, path, { body: "older" });
    google.failNextApiRequest(503);

    assert.equal(await save(), "already there");
    assert.equal(google.getObject(fileBucketName, path)?.body.toString(), "older");
  });

  /** More than the connection holds, so the store is still sending when it is closed. */
  const createLongAudio = () => Readable.from(Array.from({ length: 320 }, () => Buffer.alloc(64 * 1024)));

  it("finds a file that is there already when Google closes the connection early", async () => {
    google.addObject(fileBucketName, path, { body: "older" });
    google.closeNextUpload();
    const audio = createLongAudio();

    assert.equal(await save({ audio }), "already there");
    assert.ok(audio.destroyed);
    assert.equal(google.getObject(fileBucketName, path)?.body.toString(), "older");
  });

  it("fails when Google closes the connection early and there is no file", async () => {
    google.closeNextUpload();

    await assert.rejects(save({ audio: createLongAudio() }), { code: /^(ECONNRESET|EPIPE)$/ });
    assert.equal(google.getObject(fileBucketName, path), undefined);
  });

  it("fails with the first error when Google can't say whether there is a file", async () => {
    google.addObject(fileBucketName, path);
    google.closeNextUpload();
    google.failNextApiRequest(500, "GET");

    await assert.rejects(save({ audio: createLongAudio() }), { code: /^(ECONNRESET|EPIPE)$/ });
  });

  it("doesn't take a damaged file that it couldn't remove for one that was there", async (t) => {
    t.mock.method(CRC32C.prototype, "validate", () => false);
    google.failNextApiRequest(403, "DELETE");

    await assert.rejects(save(), { code: "FILE_NO_UPLOAD_DELETE" });
  });

  it("stores nothing when the audio fails halfway", async () => {
    const failure = new Error("The audio ended too early.");
    const audio = Readable.from(
      (async function* () {
        yield Buffer.alloc(megabyte);
        await delay(50);
        throw failure;
      })(),
    );

    await assert.rejects(save({ audio }), failure);
    await assertNotStored();
  });

  it("stores nothing when it is stopped halfway", async () => {
    const stop = new AbortController();
    const audio = new PassThrough();
    const saving = save({ audio, signal: stop.signal });
    audio.write(Buffer.alloc(megabyte));
    setTimeout(() => stop.abort(), 50);

    await assert.rejects(saving, { name: "AbortError" });
    assert.ok(audio.destroyed);
    await assertNotStored();
  });

  it("fails when it is stopped, also when there is a file", async () => {
    google.addObject(fileBucketName, path);
    const stop = new AbortController();
    const audio = new PassThrough();
    const saving = save({ audio, signal: stop.signal });
    audio.write("audio");
    setTimeout(() => stop.abort(), 50);

    await assert.rejects(saving, { name: "AbortError" });
  });

  it("stops looking for the file when it is stopped", async (t) => {
    const server = createServer((request) => {
      if (request.method === "POST") {
        request.destroy();
      } else {
        stop.abort();
      }
    }).listen(0, "127.0.0.1");
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    await once(server, "listening");
    const stop = new AbortController();
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const silentStore = new GoogleRecordingStore(connectToFakeGoogleStorage({ ...google, url }, privateKey));
    const saving = save({ audio: createLongAudio(), signal: stop.signal }, silentStore);

    await assert.rejects(Promise.race([saving, delay(5_000, "It is still looking.", { ref: false })]), {
      code: /^(ECONNRESET|EPIPE)$/,
    });
    assert.ok(stop.signal.aborted);
  });

  it("sends nothing when it was stopped before", async () => {
    await assert.rejects(save({ signal: AbortSignal.abort() }), { name: "AbortError" });
    await assertNotStored();
  });

  for (const statusCode of [403, 500]) {
    it(`fails when Google answers ${statusCode}`, async () => {
      google.failNextApiRequest(statusCode);

      await assert.rejects(save(), { code: statusCode });
      assert.equal(google.getObject(fileBucketName, path), undefined);
    });
  }

  it("takes the audio only as fast as Google reads it", async () => {
    const chunkSize = 64 * 1024;
    const chunkCount = (60 * megabyte) / chunkSize;
    let taken = 0;
    const audio = Readable.from(
      (function* () {
        for (let index = 0; index < chunkCount; index += 1) {
          taken += chunkSize;
          yield Buffer.alloc(chunkSize, index % 251);
        }
      })(),
    );
    const upload = google.holdNextUpload();
    const saving = save({ audio });
    await upload.started;

    for (let before = -1; before !== taken; ) {
      before = taken;
      await delay(300);
    }

    assert.ok(taken > 0 && taken <= 20 * megabyte, `${taken} bytes were taken`);
    upload.release();
    assert.equal(await saving, "saved");
    assert.equal(taken, 60 * megabyte);

    const body = google.getObject(fileBucketName, path)?.body;
    assert.equal(body?.length, 60 * megabyte);
    assert.ok(
      Array.from({ length: chunkCount }, (_, index) => body[index * chunkSize] === index % 251).every(Boolean),
    );
  });

  describe("with the server's own client", () => {
    it("doesn't send an upload again", async (t) => {
      sendServerClientTo(t, google.url);
      google.failNextApiRequest(503);

      await assert.rejects(save({}, new GoogleRecordingStore()), { code: 503 });
      assert.equal(getUploads().length, 1);
      assert.equal(google.getObject(fileBucketName, path), undefined);
    });

    it("removes a file that arrived damaged, also when that fails at first", async (t) => {
      sendServerClientTo(t, google.url);
      t.mock.method(CRC32C.prototype, "validate", () => false);
      google.failNextApiRequest(503, "DELETE");

      await assert.rejects(save({}, new GoogleRecordingStore()), { code: "FILE_NO_UPLOAD" });
      assert.equal(google.getObject(fileBucketName, path), undefined);
    });

    it("closes the request of a stopped upload after five minutes", async (t) => {
      const server = createServer().listen(0, "127.0.0.1");
      t.after(() => {
        server.close();
        server.closeAllConnections();
      });
      await once(server, "listening");
      sendServerClientTo(t, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      t.mock.timers.enable({ apis: ["setTimeout"] });

      const stop = new AbortController();
      const audio = new PassThrough();
      const saving = save({ audio, signal: stop.signal }, new GoogleRecordingStore());
      audio.write("audio");
      const [request, response] = (await once(server, "request")) as [IncomingMessage, ServerResponse];
      const closed = once(response, "close", { signal: AbortSignal.timeout(5_000) });
      stop.abort();
      await assert.rejects(saving, { name: "AbortError" });

      t.mock.timers.tick(300_000);

      await closed;
      assert.equal(request.complete, false);
    });
  });
});
