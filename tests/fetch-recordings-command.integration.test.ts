import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { PassThrough, Readable } from "node:stream";
import { after, before, beforeEach, describe, it, type TestContext } from "node:test";
import { format } from "node:util";

import { HttpError } from "../src/auth/http-error.js";
import { databaseConfig } from "../src/config/database.js";
import { getFileBucketName } from "../src/config/storage.js";
import { prisma } from "../src/lib/prisma.js";
import { RecordingSourceError, type SourceRecording } from "../src/recording-fetch/recording-source.js";
import { reviewRecordings } from "../src/recording-fetch/review-recordings.js";
import { startFakeGoogleStorage, type FakeGoogleStorage } from "./fake-google-storage.js";
import { startFakePlivo, type FakePlivo, type FakePlivoData, type FakePlivoRecording } from "./fake-plivo.js";
import { createRecording, customer, MemorySource, own } from "./fake-recordings.js";
import { setupIntegrationTestLifecycle } from "./integration-test-utils.js";

const fileBucketName = getFileBucketName();

setupIntegrationTestLifecycle();

const saveCall = (id: string) =>
  prisma.callRecord.create({
    data: { id, occurredAt: new Date(), callerNumber: customer, receiverNumber: own },
  });

describe("the report on recordings", () => {
  const range = { from: new Date("2026-12-22T12:00:00Z"), before: new Date("2026-12-29T12:00:00Z") };

  const review = (source: MemorySource, signal = new AbortController().signal) =>
    reviewRecordings({ source, range, signal });

  const captureErrors = (t: TestContext): string[] => {
    const lines: string[] = [];
    t.mock.method(console, "error", (...values: unknown[]) => {
      lines.push(format(...values));
    });
    return lines;
  };

  it("has a count for each question and nothing else", async () => {
    await saveCall("recording-2");
    const source = new MemorySource([
      createRecording(1, { durationMs: 58_999 }),
      createRecording(2, { durationMs: 59_000 }),
      createRecording(3, { from: `91${own}`, to: `91${customer}`, format: "wav", durationMs: 61_000 }),
      createRecording(4, { callId: "call-uuid-3", durationMs: 61_001 }),
      createRecording(5, { id: "made/up", durationMs: null }),
      createRecording(6, { format: "ogg" }),
      createRecording(7, { startedAt: null, callId: null }),
      createRecording(8, { from: "6591234567", callId: null }),
      createRecording(9, { to: "919876500099" }),
      createRecording(10, { from: "919876500002" }),
      createRecording(11, { format: customer }),
    ]);

    assert.deepEqual(await review(source), [
      "Own numbers: 3",
      "Recordings: 11",
      "Incoming: 3",
      "Outgoing: 1",
      "Skipped, id can't be used: 1",
      "Skipped, format not supported: 2",
      "Skipped, no start time: 1",
      "Skipped, not between Indian numbers: 1",
      "Skipped, none of the own numbers: 1",
      "Skipped, only own numbers: 1",
      "Format mp3: 8",
      "Format wav: 1",
      "Format ogg: 1",
      "Format other: 1",
      "Already in Vedika: 1",
      "Calls with more than one recording: 1",
      "Between 59 and 61 seconds long: 8",
      "Audio of the newest can be read: yes",
    ]);
  });

  it("tries the audio of the newest recording that isn't skipped, to its end", async () => {
    const source = new MemorySource([
      createRecording(3),
      createRecording(1, { from: "6591234567" }),
      createRecording(2),
    ]);

    assert.equal((await review(source)).at(-1), "Audio of the newest can be read: yes");
    assert.deepEqual(source.opened.map(({ id }) => id), ["recording-2"]);
    assert.ok(source.opened[0]!.stream.readableEnded);
  });

  it("says when there is no audio to try", async () => {
    const source = new MemorySource([createRecording(1, { from: "6591234567" })]);

    assert.equal((await review(source)).at(-1), "Audio of the newest can be read: none to try");
    assert.deepEqual(source.opened, []);
  });

  it("says when the audio is refused or breaks off, and logs only the status", async (t) => {
    const log = captureErrors(t);
    const refusing = new MemorySource([createRecording(1)]);
    refusing.openAudio = () => Promise.reject(new RecordingSourceError(403));
    const breaking = new MemorySource([createRecording(1)]);
    breaking.audio.set("recording-1", () =>
      Readable.from(
        (async function* () {
          yield Buffer.from("half");
          throw new TypeError(`https://media.plivo.com/${customer}`);
        })(),
      ),
    );

    for (const source of [refusing, breaking]) {
      assert.equal((await review(source)).at(-1), "Audio of the newest can be read: no");
    }

    assert.deepEqual(log, [
      '[recording-fetch] provider request failed {"step":"audio","status":403}',
      '[recording-fetch] provider request failed {"step":"audio","status":null}',
    ]);
  });

  it("fails as the fetch does when the recordings can't be read", async (t) => {
    const log = captureErrors(t);
    const source = new MemorySource([]);
    source.listRecordings = () => Promise.reject(new RecordingSourceError(401));

    await assert.rejects(review(source), new HttpError(502, "Plivo could not be reached."));
    assert.deepEqual(log, ['[recording-fetch] provider request failed {"step":"list","status":401}']);
  });

  it("can be stopped at each step", async (t) => {
    const log = captureErrors(t);
    const waitForever = async (signal: AbortSignal): Promise<never> => {
      await once(signal, "abort");
      throw signal.reason;
    };

    const changes: ((source: MemorySource) => void)[] = [
      (source) => Object.assign(source, { listOwnNumbers: waitForever }),
      (source) => source.audio.set("recording-1", () => new PassThrough()),
    ];

    for (const change of changes) {
      const source = new MemorySource([createRecording(1)]);
      change(source);
      const stop = new AbortController();
      const reason = new Error("stopped");
      setTimeout(() => stop.abort(reason), 50);

      await assert.rejects(review(source, stop.signal), (error: Error) => error === reason || error.cause === reason);
      assert.ok(source.opened.every(({ stream }) => stream.destroyed));
    }

    assert.deepEqual(log, []);
  });
});

describe("the command", () => {
  const authId = "MADE-UP-ID";
  const authToken = "made-up-token";
  let plivo: FakePlivo;
  let google: FakeGoogleStorage;
  let data: FakePlivoData;
  let beforeAnswer: () => void;

  before(async () => {
    plivo = await startFakePlivo(0, () => {
      beforeAnswer();
      return data;
    });
    google = await startFakeGoogleStorage(0);
  });

  beforeEach(() => {
    plivo.reset();
    google.reset();
    data = { numbers: [`91${own}`], recordings: [] };
    beforeAnswer = () => {};
  });

  after(async () => {
    await plivo.close();
    await google.close();
  });

  const recordingAt = (id: string, startedAt: string): FakePlivoRecording => ({
    recording_id: id,
    call_uuid: `call-of-${id}`,
    recording_start_ms: `${Date.parse(startedAt)}.00000`,
    recording_duration_ms: "30000.00000",
    add_time: new Date(Date.parse(startedAt) + 1_000).toISOString().replace("T", " ").replace("Z", "000+00:00"),
    recording_url: `https://media.plivo.com/v1/Account/${authId}/Recording/${id}.mp3`,
    from_number: `91${customer}`,
    to_number: `91${own}`,
    audio: `audio of ${id}`,
  });

  /** Sends requests for Plivo to the fake one. A time limit would end the run at once. */
  const createPreload = (): string =>
    `data:text/javascript,${encodeURIComponent(`
      const { fetch } = globalThis;
      globalThis.fetch = (address, options) => {
        const url = new URL(address);
        if (url.protocol !== "https:" || !/(^|\\.)plivo\\.com$/.test(url.hostname)) {
          throw new Error("The test asked for another address.");
        }
        return fetch("${plivo.url}" + url.pathname + url.search, options);
      };
      AbortSignal.timeout = () => AbortSignal.abort();
    `)}`;

  // Runs as in production, against this test's own database. Without --no-deprecation, stderr would also have a warning
  // about how Prisma's adapter reads relations in a transaction.
  const runCommand = (
    args: string[],
    environment: Record<string, string | undefined> = {},
  ): Promise<{ status: unknown; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        [
          "--no-deprecation",
          "--import",
          "tsx",
          "--import",
          createPreload(),
          "src/commands/fetch-recordings.ts",
          ...args,
        ],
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
            PLIVO_AUTH_ID: authId,
            PLIVO_AUTH_TOKEN: authToken,
            PLIVO_FETCH_FROM: "2026-12-28",
            ...environment,
          },
        },
        (error, stdout, stderr) => resolve({ status: error === null ? 0 : (error.code ?? error.signal), stdout, stderr }),
      );
    });

  const readFinished = (stdout: string): unknown => {
    const [, result] = /^\[recording-fetch\] finished (\{.*\})\n$/.exec(stdout) ?? [];
    assert.ok(result, stdout);
    return JSON.parse(result);
  };

  const pathOf = (id: string, day: string): string => `call-recordings/incoming/${day}/${id}__${customer}__${own}.mp3`;

  const listCallIds = async (): Promise<string[]> =>
    (await prisma.callRecord.findMany({ orderBy: { occurredAt: "asc" }, select: { id: true } })).map(({ id }) => id);

  /** The first and last moments of 1 to 10 November in India, and those next to them. */
  const recordingsAroundTheRange = (): FakePlivoRecording[] => [
    recordingAt("too-early", "2026-10-31T23:59:59.999+05:30"),
    recordingAt("first", "2026-11-01T00:00:00+05:30"),
    recordingAt("last", "2026-11-10T23:59:59.999+05:30"),
    recordingAt("too-late", "2026-11-11T00:00:00+05:30"),
  ];

  it("only reports without --confirm", async () => {
    data.recordings = recordingsAroundTheRange();

    const { status, stdout, stderr } = await runCommand(["--from", "2026-11-01", "--to", "2026-11-10"]);

    assert.equal(stderr, "");
    assert.equal(
      stdout,
      [
        "Own numbers: 1",
        "Recordings: 2",
        "Incoming: 2",
        "Outgoing: 0",
        "Skipped, id can't be used: 0",
        "Skipped, format not supported: 0",
        "Skipped, no start time: 0",
        "Skipped, not between Indian numbers: 0",
        "Skipped, none of the own numbers: 0",
        "Skipped, only own numbers: 0",
        "Format mp3: 2",
        "Already in Vedika: 0",
        "Calls with more than one recording: 0",
        "Between 59 and 61 seconds long: 0",
        "Audio of the newest can be read: yes",
        "",
      ].join("\n"),
    );
    assert.equal(status, 0);
    assert.deepEqual(google.apiRequests, []);
    assert.equal(await prisma.callRecord.count(), 0);
    assert.equal(await prisma.file.count(), 0);
  });

  it("fetches the whole range with --confirm, also before the first day of the regular fetch", async () => {
    data.recordings = recordingsAroundTheRange();
    const args = ["--from", "2026-11-01", "--to", "2026-11-10", "--confirm"];

    const first = await runCommand(args);

    assert.equal(first.stderr, "");
    assert.deepEqual(readFinished(first.stdout), {
      created: 2,
      alreadyImported: 0,
      skipped: 0,
      failed: 0,
      isListRead: true,
      isComplete: true,
    });
    assert.equal(first.status, 0);
    assert.deepEqual(await listCallIds(), ["first", "last"]);
    assert.equal(google.getObject(fileBucketName, pathOf("first", "2026/11/01"))?.body.toString(), "audio of first");
    assert.equal(google.getObject(fileBucketName, pathOf("last", "2026/11/10"))?.body.toString(), "audio of last");

    const second = await runCommand(args);

    assert.deepEqual(readFinished(second.stdout), {
      created: 0,
      alreadyImported: 2,
      skipped: 0,
      failed: 0,
      isListRead: true,
      isComplete: true,
    });
  });

  it("fills in the missing lengths of older calls of a whole month", async () => {
    data.recordings = [
      recordingAt("first", "2026-11-01T00:00:00+05:30"),
      recordingAt("middle", "2026-11-15T12:00:00+05:30"),
      recordingAt("last", "2026-11-30T23:59:59.999+05:30"),
    ];
    const saveOlderCall = (id: string, day: string, durationMs: number | null) =>
      prisma.callRecord.create({
        data: {
          id,
          occurredAt: new Date(`${day.replaceAll("/", "-")}T12:00:00+05:30`),
          callerNumber: customer,
          receiverNumber: own,
          durationMs,
          file: { create: { gcsPath: pathOf(id, day), extension: "mp3" } },
        },
      });
    await saveOlderCall("first", "2026/11/01", null);
    await saveOlderCall("middle", "2026/11/15", 45_000);
    await saveOlderCall("last", "2026/11/30", null);

    const { status, stdout, stderr } = await runCommand(["--from", "2026-11-01", "--to", "2026-11-30", "--confirm"]);

    assert.equal(status, 0, stderr);
    assert.deepEqual(readFinished(stdout), {
      created: 0,
      alreadyImported: 3,
      skipped: 0,
      failed: 0,
      isListRead: true,
      isComplete: true,
    });
    assert.deepEqual(
      await prisma.callRecord.findMany({ orderBy: { id: "asc" }, select: { id: true, durationMs: true } }),
      [
        { id: "first", durationMs: 30_000 },
        { id: "last", durationMs: 30_000 },
        { id: "middle", durationMs: 45_000 },
      ],
    );
  });

  it("ends the range now without --to", async () => {
    data.recordings = [
      recordingAt("first", "2026-11-01T00:00:00+05:30"),
      recordingAt("newest", new Date(Date.now() - 60_000).toISOString()),
    ];

    const { stdout, stderr } = await runCommand(["--from", "2026-11-01"]);

    assert.equal(stderr, "");
    assert.match(stdout, /^Recordings: 2$/m);
  });

  it("ends by itself with code 1 when a recording failed, although its upload is still open", async () => {
    data.recordings = [recordingAt("broken", "2026-11-05T12:00:00+05:30")];
    // The third request, after those for the numbers and the list, is the one for the audio.
    beforeAnswer = () => {
      if (plivo.requests.length === 2) {
        plivo.answerNext((response) => {
          response.writeHead(200, { "content-type": "audio/mpeg", "content-length": 1_000_000 }).write("half");
          setTimeout(() => response.destroy(), 300);
        });
      }
    };

    const { status, stdout, stderr } = await runCommand(["--from", "2026-11-05", "--to", "2026-11-05", "--confirm"]);

    assert.equal(status, 1, stderr);
    assert.deepEqual(readFinished(stdout), {
      created: 0,
      alreadyImported: 0,
      skipped: 0,
      failed: 1,
      isListRead: true,
      isComplete: true,
    });
    assert.match(stderr, /^\[recording-fetch\] recording failed \{"objectId":"[0-9a-f]{16}",.*\}\n$/);
    assert.equal(google.getObject(fileBucketName, pathOf("broken", "2026/11/05")), undefined);
  });

  it("gives only the status when Plivo refuses", async () => {
    for (const option of [[], ["--confirm"]]) {
      plivo.reset();
      plivo.answerNext((response) => response.writeHead(401).end(`${authId} ${authToken} ${own}`));

      const { status, stdout, stderr } = await runCommand(["--from", "2026-11-01", ...option]);

      assert.equal(status, 1);
      assert.equal(stdout, "");
      // Both requests are sent at once, so either can be the one that is refused.
      assert.match(
        stderr,
        /^\[recording-fetch\] provider request failed \{"step":"(numbers|list)","status":401\}\nPlivo could not be reached\.\n$/,
      );
    }
  });

  it("refuses arguments and ranges that it can't use", async () => {
    const usage = "Use: --from YYYY-MM-DD [--to YYYY-MM-DD] [--confirm].\n";
    const wrongDay = (name: string) => `${name} must be a day that exists, written as YYYY-MM-DD.\n`;
    const emptyRange = "--from must not be after --to, and not after today.\n";
    const later = new Date(Date.now() + 48 * 60 * 60_000).toISOString().slice(0, 10);

    const cases: [string[], string][] = [
      [[], usage],
      [["--confirm"], usage],
      [["--to", "2026-11-10"], usage],
      [["--from"], usage],
      [["2026-11-01"], usage],
      [["--from", "2026-11-01", "--confirm", "--confirm"], usage],
      [["--from", "2026-11-01", "--apply"], usage],
      [["--from", "2026-11-01", "--from", "2026-11-02"], usage],
      [["--from", "--confirm"], wrongDay("--from")],
      [["--from", "2026-02-30"], wrongDay("--from")],
      [["--from", "01-11-2026", "--confirm"], wrongDay("--from")],
      [["--from", "2026-11-01", "--to", "2026-11-31", "--confirm"], wrongDay("--to")],
      [["--from", "2026-11-01", "--to", "--confirm"], wrongDay("--to")],
      [["--from", "2026-11-10", "--to", "2026-11-09", "--confirm"], emptyRange],
      [["--from", later], emptyRange],
      [["--from", later, "--to", later, "--confirm"], emptyRange],
    ];

    await Promise.all(
      cases.map(async ([args, stderr]) =>
        assert.deepEqual(await runCommand(args), { status: 1, stdout: "", stderr }, args.join(" ")),
      ),
    );
    assert.deepEqual(plivo.requests, []);
  });

  it("needs the Plivo settings", async () => {
    const without = { PLIVO_AUTH_ID: undefined, PLIVO_AUTH_TOKEN: undefined, PLIVO_FETCH_FROM: undefined };

    assert.deepEqual(await runCommand(["--from", "2026-11-01"], without), {
      status: 1,
      stdout: "",
      stderr: "PLIVO_AUTH_ID, PLIVO_AUTH_TOKEN and PLIVO_FETCH_FROM must be set.\n",
    });
  });
});
