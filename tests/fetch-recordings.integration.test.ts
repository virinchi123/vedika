import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough, Readable } from "node:stream";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { format } from "node:util";

import pg from "pg";

import { HttpError } from "../src/auth/http-error.js";
import { importFinalizedCallRecord } from "../src/call-record/call-record.service.js";
import { Prisma } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import {
  fetchRecordings,
  findImportedCallIds,
  getRegularRange,
  type FetchResult,
} from "../src/recording-fetch/fetch-recordings.js";
import { RecordingSourceError, type RecordingSource } from "../src/recording-fetch/recording-source.js";
import type { RecordingStore } from "../src/recording-fetch/recording-store.js";
import { createRecording, customer, MemorySource, MemoryStore, own } from "./fake-recordings.js";
import { setupIntegrationTestLifecycle, waitForBlockedStatement } from "./integration-test-utils.js";

const otherOwn = "9876500002";
const range = { from: new Date("2026-12-22T12:00:00Z"), before: new Date("2026-12-29T12:00:00Z") };

const pathOf = (number: number): string =>
  `call-recordings/incoming/2026/12/29/recording-${number}__${customer}__${own}.mp3`;

const importStorageEvent = (path: string, recordedAt: Date, durationMs: number | null) =>
  importFinalizedCallRecord({ path, timeCreated: new Date(), recordedAt: recordedAt.toISOString(), durationMs });

const run = (source: RecordingSource, store: RecordingStore, signal = new AbortController().signal) =>
  fetchRecordings({ source, store, range, signal });

const captureLog = (t: TestContext): string[] => {
  const lines: string[] = [];

  for (const method of ["debug", "info", "log", "warn", "error"] as const) {
    t.mock.method(console, method, (...values: unknown[]) => {
      lines.push(format(...values));
    });
  }

  return lines;
};

/** What each finished run logs. */
const finished = (result: FetchResult): string => `[recording-fetch] finished ${JSON.stringify(result)}`;

const waitUntil = async (isTrue: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (isTrue()) {
      return;
    }

    await delay(10);
  }

  throw new Error("It didn't happen in time.");
};

/** Like a provider that never answers. */
const waitForEnd = async (signal: AbortSignal): Promise<never> => {
  await once(signal, "abort");
  throw signal.reason;
};

/** Ends when `open` is called. */
const createGate = (): { opened: Promise<void>; open: () => void } => {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
};

const readLengths = async (): Promise<Record<string, number | null>> =>
  Object.fromEntries(
    (await prisma.callRecord.findMany({ orderBy: { id: "asc" } })).map(({ id, durationMs }) => [id, durationMs]),
  );

const listCalls = () =>
  prisma.callRecord.findMany({
    orderBy: { occurredAt: "desc" },
    select: {
      id: true,
      callerNumber: true,
      receiverNumber: true,
      occurredAt: true,
      durationMs: true,
      file: { select: { gcsPath: true } },
      customerInteraction: { select: { interactionType: true, occurredAt: true } },
    },
  });

/** Exactly one call for each number, each with one file, one interaction, its start time and its length. */
const assertCalls = async (numbers: number[]): Promise<void> => {
  assert.deepEqual(
    (await listCalls()).map(({ id, occurredAt, durationMs, file }) => [id, occurredAt, durationMs, file?.gcsPath]),
    numbers.map((number) => [`recording-${number}`, createRecording(number).startedAt, 60_000, pathOf(number)]),
  );
  assert.equal(await prisma.file.count(), numbers.length);
  assert.equal(await prisma.customerInteraction.count(), numbers.length);
};

describe("one run of the recording fetch", () => {
  setupIntegrationTestLifecycle();

  it("brings new recordings into Vedika once", async () => {
    const recordings = [
      createRecording(1),
      createRecording(2, { from: `91${otherOwn}`, to: `91${customer}` }),
      createRecording(3, { format: "wav" }),
    ];
    const source = new MemorySource(recordings);
    const store = new MemoryStore();

    assert.deepEqual(await run(source, store), {
      created: 3,
      alreadyImported: 0,
      skipped: 0,
      failed: 0,
      isListRead: true,
      isComplete: true,
    });

    const folder = "2026/12/29";
    const expected = [
      {
        path: `call-recordings/incoming/${folder}/recording-1__${customer}__${own}.mp3`,
        numbers: [customer, own],
        interactionType: "PHONE_IN",
      },
      {
        path: `call-recordings/outgoing/${folder}/recording-2__${otherOwn}__${customer}.mp3`,
        numbers: [otherOwn, customer],
        interactionType: "PHONE_OUT",
      },
      {
        path: `call-recordings/incoming/${folder}/recording-3__${customer}__${own}.wav`,
        numbers: [customer, own],
        interactionType: "PHONE_IN",
      },
    ];
    assert.deepEqual(
      await listCalls(),
      expected.map(({ path, numbers, interactionType }, index) => ({
        id: recordings[index]!.id,
        callerNumber: numbers[0],
        receiverNumber: numbers[1],
        occurredAt: recordings[index]!.startedAt,
        durationMs: 60_000,
        file: { gcsPath: path },
        customerInteraction: { interactionType, occurredAt: recordings[index]!.startedAt },
      })),
    );
    assert.deepEqual(
      Object.fromEntries(store.files),
      Object.fromEntries(
        expected.map(({ path }, index) => [
          path,
          {
            audio: `audio of ${recordings[index]!.id}`,
            contentType: "audio/mpeg",
            recordedAt: recordings[index]!.startedAt,
            durationMs: 60_000,
          },
        ]),
      ),
    );

    const sameSource = new MemorySource(recordings);
    assert.deepEqual(await run(sameSource, store), {
      created: 0,
      alreadyImported: 3,
      skipped: 0,
      failed: 0,
      isListRead: true,
      isComplete: true,
    });
    assert.deepEqual(sameSource.opened, []);
    assert.equal(await prisma.callRecord.count(), 3);
  });

  it("asks the provider for the given range", async () => {
    const source = new MemorySource([]);
    const asked: unknown[] = [];
    source.listRecordings = async (...input: unknown[]) => {
      asked.push(input[0]);
      return [];
    };

    await run(source, new MemoryStore());

    assert.deepEqual(asked, [range]);
  });

  it("looks up known calls in one query per 100 recordings, and fills in lengths with one more", async (t) => {
    const recordings = Array.from({ length: 250 }, (_, index) => createRecording(index));
    await prisma.callRecord.createMany({
      data: recordings.map(({ id, startedAt }) => ({
        id,
        occurredAt: startedAt!,
        callerNumber: customer,
        receiverNumber: own,
      })),
    });
    const { query } = pg.Pool.prototype;
    const statements: string[] = [];
    t.mock.method(pg.Pool.prototype, "query", function (this: pg.Pool, ...args: unknown[]) {
      statements.push((args[0] as { text?: string }).text ?? "");
      return Reflect.apply(query, this, args) as unknown;
    });

    const result = await run(new MemorySource(recordings), new MemoryStore());

    assert.equal(result.alreadyImported, 250);
    assert.equal(statements.length, 4, statements.join("\n"));

    const ids = recordings.map(({ id }) => id);
    assert.deepEqual(await findImportedCallIds([...ids, "unknown"]), new Set(ids));
  });

  it("makes the call of a recording that is in the storage already, with its start time", async () => {
    const source = new MemorySource([createRecording(1)]);
    const store: RecordingStore = { save: async () => "already there" };

    assert.equal((await run(source, store)).created, 1);

    await assertCalls([1]);
    assert.ok(source.opened[0]!.stream.destroyed, "The audio stayed open.");
  });

  it("makes a call without a length when the provider gives none that can be used", async () => {
    const recordings = [null, 0].map((durationMs, index) => createRecording(index, { durationMs }));

    assert.equal((await run(new MemorySource(recordings), new MemoryStore())).created, 2);
    assert.deepEqual(await readLengths(), { "recording-0": null, "recording-1": null });
  });

  it("fills in the length of a call that is there without one, and changes no other", async () => {
    const saveCall = (number: number, durationMs: number | null, path = pathOf(number)) =>
      prisma.callRecord.create({
        data: {
          id: `recording-${number}`,
          occurredAt: createRecording(number).startedAt!,
          callerNumber: customer,
          receiverNumber: own,
          durationMs,
          file: { create: { gcsPath: path, extension: "mp3" } },
        },
      });
    await saveCall(1, null);
    const { updatedAt } = await saveCall(2, 45_000);
    await saveCall(3, null, "call-recordings/incoming/2026/12/29/another-file.mp3");
    await saveCall(4, null);
    await saveCall(5, null);
    const source = new MemorySource([
      createRecording(1, { durationMs: 75_250 }),
      createRecording(2),
      createRecording(3),
      createRecording(4, { durationMs: null }),
    ]);

    assert.deepEqual(await run(source, new MemoryStore()), {
      created: 0,
      alreadyImported: 4,
      skipped: 0,
      failed: 0,
      isListRead: true,
      isComplete: true,
    });
    assert.deepEqual(await readLengths(), {
      "recording-1": 75_250,
      "recording-2": 45_000,
      "recording-3": null,
      "recording-4": null,
      "recording-5": null,
    });
    assert.deepEqual(
      (await prisma.callRecord.findUniqueOrThrow({ where: { id: "recording-2" } })).updatedAt,
      updatedAt,
    );
    assert.deepEqual(source.opened, []);
  });

  it("asks for the numbers and the list at the same time", { timeout: 5_000 }, async () => {
    const source = new MemorySource([createRecording(1)]);
    const { listOwnNumbers, listRecordings } = source;
    const numbers = createGate();
    const list = createGate();
    const asked: string[] = [];
    source.listOwnNumbers = async () => {
      asked.push("numbers");
      await numbers.opened;
      return listOwnNumbers.call(source);
    };
    source.listRecordings = async () => {
      asked.push("list");
      await list.opened;
      return listRecordings.call(source);
    };

    const running = run(source, new MemoryStore());
    await waitUntil(() => asked.length === 2);
    list.open();
    numbers.open();

    assert.equal((await running).created, 1);
  });

  describe("when the storage reports the new file itself", () => {
    const expected = { created: 1, alreadyImported: 0, skipped: 0, failed: 0, isListRead: true, isComplete: true };

    it("counts the call as created when that comes first", async (t) => {
      const log = captureLog(t);
      const store = new MemoryStore();
      store.afterSaving = async (path, recordedAt, durationMs) => {
        assert.equal((await importStorageEvent(path, recordedAt, durationMs)).result.created, 1);
      };

      assert.deepEqual(await run(new MemorySource([createRecording(1)]), store), expected);
      await assertCalls([1]);
      assert.deepEqual(log, [finished(expected)]);
    });

    it("makes one call when both start together", async (t) => {
      const log = captureLog(t);
      const store = new MemoryStore();
      let event: ReturnType<typeof importStorageEvent> | undefined;
      store.afterSaving = async (path, recordedAt, durationMs) => {
        event = importStorageEvent(path, recordedAt, durationMs);
      };

      assert.deepEqual(await run(new MemorySource([createRecording(1)]), store), expected);
      assert.equal((await event)?.result.skipped, 0);
      await assertCalls([1]);
      assert.deepEqual(log, [finished(expected)]);
    });

    it("makes one call when that is saved while the run saves its own", async (t) => {
      const log = captureLog(t);
      const store = new MemoryStore();
      let event: Promise<unknown> = Promise.resolve();
      store.afterSaving = async (path, occurredAt) => {
        let isInserted = false;
        event = prisma.$transaction(async (transaction) => {
          const file = await transaction.file.create({ data: { gcsPath: path, extension: "mp3" } });
          isInserted = true;
          await waitForBlockedStatement('INSERT INTO "public"."File"');
          await transaction.callRecord.create({
            data: {
              id: "recording-1",
              occurredAt,
              callerNumber: customer,
              receiverNumber: own,
              durationMs: 60_000,
              file: { connect: { id: file.id } },
              customerInteraction: { create: { interactionType: "PHONE_IN", occurredAt } },
            },
          });
        });
        await waitUntil(() => isInserted);
      };

      assert.deepEqual(await run(new MemorySource([createRecording(1)]), store), expected);
      await event;
      await assertCalls([1]);
      assert.deepEqual(log, [finished(expected)]);
    });

    it("makes one call when that comes between looking for the call and for the file", async (t) => {
      const log = captureLog(t);
      const { query } = pg.Pool.prototype;
      let isPending = true;
      t.mock.method(pg.Pool.prototype, "query", async function (this: pg.Pool, ...args: unknown[]) {
        if (isPending && (args[0] as { text?: string }).text?.includes('FROM "public"."File"')) {
          isPending = false;
          await importStorageEvent(pathOf(1), createRecording(1).startedAt!, 60_000);
        }

        return Reflect.apply(query, this, args) as unknown;
      });

      assert.deepEqual(await run(new MemorySource([createRecording(1)]), new MemoryStore()), expected);
      assert.equal(isPending, false);
      await assertCalls([1]);
      assert.deepEqual(log, [finished(expected)]);
    });
  });

  it("can run twice at the same moment", async (t) => {
    const log = captureLog(t);
    const source = new MemorySource([createRecording(1), createRecording(2), createRecording(3)]);
    // Both runs have looked up the calls before either makes one.
    source.beforeOpening = () => waitUntil(() => source.opened.length >= 4);
    const store = new MemoryStore();

    const results = await Promise.all([run(source, store), run(source, store)]);

    const expected = { created: 3, alreadyImported: 0, skipped: 0, failed: 0, isListRead: true, isComplete: true };
    assert.deepEqual(results, [expected, expected]);
    assert.equal(store.files.size, 3);
    await assertCalls([1, 2, 3]);
    assert.deepEqual(log, [finished(expected), finished(expected)]);
  });

  it("goes on after a failure, and the next run finishes what failed", async (t) => {
    const log = captureLog(t);
    const recordings = [createRecording(1), createRecording(2), createRecording(3), createRecording(4)];
    const source = new MemorySource(recordings);
    source.audio.set("recording-1", () =>
      Readable.from(
        (async function* () {
          yield Buffer.from("half");
          throw new TypeError("terminated");
        })(),
      ),
    );
    source.openAudio = ((openAudio) => async (recording, signal) => {
      if (recording.id === "recording-2") {
        throw new RecordingSourceError(404);
      }

      return openAudio.call(source, recording, signal);
    })(source.openAudio);
    const store = new MemoryStore();
    // Recordings 3 and 4 are imported at the same time, in either order. Only the import of 3 fails, and only once.
    const { query } = pg.Client.prototype;
    let isPending = true;
    t.mock.method(pg.Client.prototype, "query", function (this: pg.Client, ...args: unknown[]) {
      const { text, values } = args[0] as { text?: string; values?: unknown[] };

      if (isPending && text?.startsWith('INSERT INTO "public"."File"') && values?.includes(pathOf(3))) {
        isPending = false;
        return Promise.reject(
          new Prisma.PrismaClientKnownRequestError(`No answer for ${pathOf(3)}`, { code: "P2028", clientVersion: "test" }),
        );
      }

      return Reflect.apply(query, this, args) as unknown;
    });

    assert.deepEqual(await run(source, store), {
      created: 1,
      alreadyImported: 0,
      skipped: 0,
      failed: 3,
      isListRead: true,
      isComplete: true,
    });
    assert.deepEqual([...store.files.keys()], [pathOf(3), pathOf(4)]);
    await assertCalls([4]);
    const failures = log.filter((line) => line.startsWith("[recording-fetch] recording failed "));
    assert.deepEqual(
      failures.map((line) => {
        const { errorClass, errorCode } = JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>;
        return [errorClass, errorCode];
      }).sort(),
      [
        ["PrismaClientKnownRequestError", "P2028"],
        ["RecordingSourceError", 404],
        ["TypeError", "unclassified"],
      ],
    );

    assert.deepEqual(await run(new MemorySource(recordings), store), {
      created: 3,
      alreadyImported: 1,
      skipped: 0,
      failed: 0,
      isListRead: true,
      isComplete: true,
    });
    await assertCalls([1, 2, 3, 4]);
  });

  it("closes the audio when the storage fails", async (t) => {
    captureLog(t);
    const source = new MemorySource([createRecording(1)]);
    const store: RecordingStore = { save: () => Promise.reject(new Error("refused")) };

    assert.equal((await run(source, store)).failed, 1);
    assert.ok(source.opened[0]!.stream.destroyed);
  });

  it("counts each skipped recording once and logs only reasons and counts", async (t) => {
    const log = captureLog(t);
    const source = new MemorySource([
      createRecording(1, { from: "6591234567" }),
      createRecording(2),
      createRecording(3, { from: null, startedAt: null }),
      createRecording(4, { to: "sip:made-up@phone.plivo.com" }),
    ]);

    const expected = { created: 1, alreadyImported: 0, skipped: 3, failed: 0, isListRead: true, isComplete: true };
    assert.deepEqual(await run(source, new MemoryStore()), expected);
    assert.deepEqual(log.sort(), [
      finished(expected),
      '[recording-fetch] recordings skipped {"reason":"no_start_time","count":1}',
      '[recording-fetch] recordings skipped {"reason":"not_an_indian_number","count":2}',
    ]);
    assert.deepEqual(source.opened.map(({ id }) => id), ["recording-2"]);
  });

  it("counts a recording that the import skips", async (t) => {
    const log = captureLog(t);
    await prisma.file.create({ data: { gcsPath: pathOf(1), extension: "mp3" } });

    const result = await run(new MemorySource([createRecording(1)]), new MemoryStore());

    assert.deepEqual(result, { created: 0, alreadyImported: 0, skipped: 1, failed: 0, isListRead: true, isComplete: true });
    assert.equal(log.length, 2);
    assert.match(log[0]!, /"reasonCode":"orphaned_file"/);
    assert.equal(log[1], finished(result));
  });

  it("starts with the newest and copies at most two at a time", async () => {
    const source = new MemorySource([3, 1, 5, 2, 4].map((number) => createRecording(number)));
    let open = 0;
    let mostOpen = 0;

    for (const { id } of source.recordings) {
      source.audio.set(id, () => {
        open += 1;
        mostOpen = Math.max(mostOpen, open);
        const audio = new PassThrough();
        audio.once("close", () => (open -= 1));
        setTimeout(() => audio.end("audio"), 50);
        return audio;
      });
    }

    assert.equal((await run(source, new MemoryStore())).created, 5);
    assert.equal(mostOpen, 2);
    assert.deepEqual(
      source.opened.map(({ id }) => id),
      [1, 2, 3, 4, 5].map((number) => `recording-${number}`),
    );
  });

  it("stops the copies under way when its time is up", async (t) => {
    const log = captureLog(t);
    // Nothing else is waiting then, so only the copies under way are left for the next run.
    const recordings = [1, 2, 3].map((number) => createRecording(number));
    const source = new MemorySource(recordings);

    for (const id of ["recording-2", "recording-3"]) {
      source.audio.set(id, () => {
        const endless = new PassThrough();
        endless.write("half");
        return endless;
      });
    }

    const store = new MemoryStore();
    const stop = new AbortController();
    const running = run(source, store, stop.signal);
    await waitUntil(() => source.opened.length === 3);
    stop.abort();

    const expected = { created: 1, alreadyImported: 0, skipped: 0, failed: 0, isListRead: true, isComplete: false };
    assert.deepEqual(await running, expected);
    assert.equal(source.opened.length, 3);
    assert.ok(source.opened.every(({ stream }) => stream.destroyed));
    assert.deepEqual([...store.files.keys()], [pathOf(1)]);
    assert.deepEqual(log, [finished(expected)]);

    assert.deepEqual(await run(new MemorySource(recordings), store), {
      created: 2,
      alreadyImported: 1,
      skipped: 0,
      failed: 0,
      isListRead: true,
      isComplete: true,
    });
  });

  it("stops waiting for the audio when its time is up", { timeout: 5_000 }, async (t) => {
    const log = captureLog(t);
    // As above, nothing else is waiting.
    const source = new MemorySource([1, 2].map((number) => createRecording(number)));
    const store = new MemoryStore();
    const stop = new AbortController();
    let requests = 0;
    source.openAudio = (_recording, signal) => {
      requests += 1;
      return waitForEnd(signal);
    };

    const running = run(source, store, stop.signal);
    await waitUntil(() => requests === 2);
    stop.abort();

    const expected = { created: 0, alreadyImported: 0, skipped: 0, failed: 0, isListRead: true, isComplete: false };
    assert.deepEqual(await running, expected);
    assert.equal(store.files.size, 0);
    await assertCalls([]);
    assert.deepEqual(log, [finished(expected)]);
  });

  it("isn't complete when recordings are waiting, even if no copy was cut off", async () => {
    const source = new MemorySource([1, 2, 3].map((number) => createRecording(number)));
    const store = new MemoryStore();
    const stop = new AbortController();
    store.afterSaving = async () => {
      await waitUntil(() => store.files.size === 2);
      stop.abort();
    };

    assert.deepEqual(await run(source, store, stop.signal), {
      created: 2,
      alreadyImported: 0,
      skipped: 0,
      failed: 0,
      isListRead: true,
      isComplete: false,
    });
    assert.equal(source.opened.length, 2);
  });

  it("logs both steps when its time is up while neither is read", async (t) => {
    const log = captureLog(t);
    const source = new MemorySource([]);
    const stop = new AbortController();
    source.listOwnNumbers = (signal?: AbortSignal) => waitForEnd(signal!);
    source.listRecordings = (_range?: unknown, signal?: AbortSignal) => waitForEnd(signal!);

    const running = run(source, new MemoryStore(), stop.signal);
    stop.abort();

    const expected = { created: 0, alreadyImported: 0, skipped: 0, failed: 0, isListRead: false, isComplete: false };
    assert.deepEqual(await running, expected);
    assert.deepEqual(log.sort(), [
      finished(expected),
      '[recording-fetch] time was up while reading {"step":"list"}',
      '[recording-fetch] time was up while reading {"step":"numbers"}',
    ]);
  });

  for (const { step, method, otherMethod, isListRead } of [
    { step: "numbers", method: "listOwnNumbers", otherMethod: "listRecordings", isListRead: true },
    { step: "list", method: "listRecordings", otherMethod: "listOwnNumbers", isListRead: false },
  ] as const) {
    it(`answers with zeros and logs the step when its time is up while reading the ${step}`, async (t) => {
      const log = captureLog(t);
      const source = new MemorySource([createRecording(1)]);
      const stop = new AbortController();
      const wait = async (signal: AbortSignal): Promise<never> => {
        setTimeout(() => stop.abort(), 10);
        return waitForEnd(signal);
      };
      Object.assign(source, { [method]: (...args: unknown[]) => wait(args.at(-1) as AbortSignal) });

      const expected = { created: 0, alreadyImported: 0, skipped: 0, failed: 0, isListRead, isComplete: false };
      assert.deepEqual(await run(source, new MemoryStore(), stop.signal), expected);
      assert.deepEqual(log, [
        `[recording-fetch] time was up while reading ${JSON.stringify({ step })}`,
        finished(expected),
      ]);
    });

    it(`ends the other request when the ${step} can't be read`, { timeout: 5_000 }, async (t) => {
      const log = captureLog(t);
      const source = new MemorySource([createRecording(1)]);
      let isOtherEnded = false;
      Object.assign(source, {
        [method]: () => Promise.reject(new RecordingSourceError(500)),
        [otherMethod]: async (...args: unknown[]) => {
          await once(args.at(-1) as AbortSignal, "abort");
          isOtherEnded = true;
          throw new RecordingSourceError(null);
        },
      });

      await assert.rejects(run(source, new MemoryStore()), new HttpError(502, "Plivo could not be reached."));
      await waitUntil(() => isOtherEnded);
      assert.deepEqual(log, [`[recording-fetch] provider request failed {"step":"${step}","status":500}`]);
    });

    for (const { error, status } of [
      { error: new RecordingSourceError(401), status: 401 },
      { error: new RecordingSourceError(null), status: null },
      { error: new Error(`https://api.plivo.com/${own}`), status: null },
    ]) {
      it(`fails with 502 when the ${step} can't be read: ${error.name} ${status}`, async (t) => {
        const log = captureLog(t);
        const source = new MemorySource([createRecording(1)]);
        Object.assign(source, { [method]: () => Promise.reject(error) });

        await assert.rejects(run(source, new MemoryStore()), new HttpError(502, "Plivo could not be reached."));
        assert.deepEqual(log, [
          `[recording-fetch] provider request failed ${JSON.stringify({ step, status })}`,
        ]);
      });
    }
  }

  it("logs no phone number, recording id, path or link", async (t) => {
    const log = captureLog(t);
    const source = new MemorySource([
      createRecording(1, { from: "6591234567" }),
      createRecording(2),
      createRecording(3),
      createRecording(4),
      createRecording(5),
    ]);
    const describeAll = (number: number) =>
      `${pathOf(number)} recording-${number} https://media.plivo.com/link-${number}.mp3`;
    source.audio.set("recording-2", () =>
      Readable.from(
        (async function* () {
          yield Buffer.from("half");
          throw Object.assign(new Error(describeAll(2)), { name: describeAll(2), code: describeAll(2) });
        })(),
      ),
    );
    const store = new MemoryStore();
    store.afterSaving = async (path) => {
      if (path === pathOf(3)) {
        throw new Error(describeAll(3));
      }
    };
    await prisma.file.create({ data: { gcsPath: pathOf(4), extension: "mp3" } });
    const { $transaction } = prisma;
    t.after(() => Object.defineProperty(prisma, "$transaction", { configurable: true, value: $transaction }));
    Object.defineProperty(prisma, "$transaction", {
      configurable: true,
      value: () => Promise.reject(new Error(describeAll(5))),
    });

    assert.deepEqual(await run(source, store), {
      created: 0,
      alreadyImported: 0,
      skipped: 2,
      failed: 3,
      isListRead: true,
      isComplete: true,
    });
    // One for the reason, three for the failures, two of the import, and one at the end.
    assert.equal(log.length, 7, log.join("\n"));
    assert.doesNotMatch(log.join("\n"), /98765|6591234567|recording-\d|call-recordings\/|https?:|link-\d|plivo\.com/);
  });
});

describe("the range of a regular run", () => {
  const now = new Date("2026-12-29T12:00:00Z");

  it("is the last 7 days", () => {
    assert.deepEqual(getRegularRange(now, new Date("2026-01-01T00:00:00Z")), {
      from: new Date("2026-12-22T12:00:00Z"),
      before: now,
    });
  });

  it("doesn't start before the first day to fetch", () => {
    const fetchFrom = new Date("2026-12-27T18:30:00Z");
    assert.deepEqual(getRegularRange(now, fetchFrom), { from: fetchFrom, before: now });
  });
});
