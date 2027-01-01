import assert from "node:assert/strict";
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import { buffer } from "node:stream/consumers";
import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { inspect } from "node:util";

import { PlivoRecordingSource } from "../src/recording-fetch/plivo-source.js";
import { RecordingSourceError, type SourceRecording } from "../src/recording-fetch/recording-source.js";
import { startFakePlivo, type FakePlivo, type FakePlivoData, type FakePlivoRecording } from "./fake-plivo.js";

const authId = "TESTACCOUNT";
const authToken = "made-up-password";
const authorization = `Basic ${Buffer.from(`${authId}:${authToken}`).toString("base64")}`;
const minuteInMs = 60_000;
const hourInMs = 60 * minuteInMs;
const dayInMs = 24 * hourInMs;
const weekInMs = 7 * dayInMs;

let plivo: FakePlivo;
let source: PlivoRecordingSource;
let data: FakePlivoData;
let readData: () => FakePlivoData | Promise<FakePlivoData>;

const never = (): AbortSignal => new AbortController().signal;
const toPlivoTime = (time: Date | number): string =>
  new Date(time).toISOString().replace("T", " ").replace("Z", "000+00:00");

/** Started at `startedAt` and added two minutes later, unless `fields` say otherwise. */
const recordingAt = (id: string, startedAt: string | number, fields: Partial<FakePlivoRecording> = {}): FakePlivoRecording => ({
  recording_id: id,
  recording_start_ms: `${new Date(startedAt).getTime()}.00000`,
  add_time: toPlivoTime(new Date(startedAt).getTime() + 2 * minuteInMs),
  from_number: "919876500001",
  to_number: "919876500002",
  ...fields,
});

const listIds = async (from: string | Date, before: string | Date): Promise<string[]> =>
  (await source.listRecordings({ from: new Date(from), before: new Date(before) }, never())).map(({ id }) => id);

const audioAt = (audioUrl: string): SourceRecording => ({
  id: "recording-1",
  callId: null,
  from: "919876500001",
  to: "919876500002",
  format: "mp3",
  startedAt: null,
  durationMs: null,
  audioUrl,
});

/** By offset, because pages that are asked for together can arrive in any order. */
const queriesTo = (kind: "Number" | "Recording"): Record<string, string>[] =>
  plivo.requests
    .filter(({ url }) => url.pathname === `/v1/Account/${authId}/${kind}/`)
    .map(({ url }) => Object.fromEntries(url.searchParams))
    .sort((first, second) => Number(first.offset) - Number(second.offset));

/** For `readData`: the offset of the page that is being answered. */
const askedOffset = (): string | null => plivo.requests.at(-1)!.url.searchParams.get("offset");

/** Each a minute after the one before. */
const manyRecordings = (count: number): FakePlivoRecording[] =>
  Array.from({ length: count }, (_, index) =>
    recordingAt(`recording-${index}`, Date.parse("2026-12-01T10:00:00Z") + index * minuteInMs),
  );

const isSourceError =
  (status: number | null, address = plivo.url) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof RecordingSourceError, inspect(error));
    assert.equal(error.status, status);
    assert.equal(error.cause, undefined);

    // Everything that a log could print, apart from the places in the code.
    const text = inspect({ ...error, message: error.message, stack: error.stack?.split("\n    at ")[0] });

    for (const secret of [address, new URL(address).hostname, authId, authToken, authorization]) {
      assert.ok(!text.includes(secret), text);
    }

    return true;
  };

type Sent = { url: string; authorization: string | null };

/** In place of the internet: the answers in their order, and what was sent. */
const replaceFetch = (...answers: Response[]): Sent[] => {
  const sent: Sent[] = [];
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    sent.push({ url: request.url, authorization: request.headers.get("authorization") });
    // The real fetch would follow a redirect by itself, past the checks of the source.
    assert.equal(request.redirect, "manual");
    return answers.shift() ?? new Response("audio", { headers: { "content-length": "5" } });
  });
  return sent;
};

before(async () => {
  plivo = await startFakePlivo(0, () => readData());
  source = new PlivoRecordingSource({
    authId,
    authToken,
    apiBaseUrl: plivo.url,
    isTrustedAudioUrl: (url) => url.origin === plivo.url,
  });
});

beforeEach(() => {
  data = { numbers: [], recordings: [] };
  readData = () => data;
  plivo.reset();
});

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

after(() => plivo.close());

describe("the own numbers", () => {
  it("are read page by page", async () => {
    data.numbers = Array.from({ length: 45 }, (_, index) => String(919876500000 + index));

    assert.deepEqual(await source.listOwnNumbers(never()), data.numbers);
    assert.deepEqual(queriesTo("Number"), [
      { services: "voice", limit: "20", offset: "0" },
      { services: "voice", limit: "20", offset: "20" },
      { services: "voice", limit: "20", offset: "40" },
    ]);
    assert.deepEqual(new Set(plivo.requests.map((request) => request.authorization)), new Set([authorization]));
  });

  it("are asked for at Plivo unless another address is given", async () => {
    const sent = replaceFetch(Response.json({ meta: { total_count: 1 }, objects: [{ number: "919876500001" }] }));

    assert.deepEqual(await new PlivoRecordingSource({ authId, authToken }).listOwnNumbers(never()), ["919876500001"]);
    assert.deepEqual(sent, [
      { url: `https://api.plivo.com/v1/Account/${authId}/Number/?services=voice&limit=20&offset=0`, authorization },
    ]);
  });

  it("can be none", async () => {
    assert.deepEqual(await source.listOwnNumbers(never()), []);
  });
});

describe("the list of recordings", () => {
  it("gives what Vedika needs of a recording", async () => {
    data.recordings = [
      recordingAt("recording-1", 1_407_235_163_907, {
        call_uuid: "call-1",
        recording_duration_ms: "345100.00000",
        recording_format: "wav",
        recording_url: "https://media.plivo.com/recording-1.wav",
      }),
    ];

    assert.deepEqual(
      await source.listRecordings({ from: new Date("2014-08-05"), before: new Date("2014-08-06") }, never()),
      [
        {
          id: "recording-1",
          callId: "call-1",
          from: "919876500001",
          to: "919876500002",
          format: "wav",
          startedAt: new Date(1_407_235_163_907),
          durationMs: 345_100,
          audioUrl: "https://media.plivo.com/recording-1.wav",
        },
      ],
    );
  });

  it("gives null for what is missing or unreadable", async () => {
    data.recordings = [
      recordingAt("missing", "2026-12-01T10:00:00Z", { from_number: undefined, to_number: null }),
      recordingAt("unreadable", "2026-12-01T09:00:00Z", { recording_duration_ms: "long", call_uuid: null }),
    ];

    const recordings = await source.listRecordings(
      { from: new Date("2026-12-01"), before: new Date("2026-12-02") },
      never(),
    );

    assert.deepEqual(
      recordings.map(({ id, callId, from, to, durationMs }) => [id, callId, from, to, durationMs]),
      [
        ["missing", null, null, null, null],
        ["unreadable", null, "919876500001", "919876500002", null],
      ],
    );
  });

  it("takes the start from the time of adding when Plivo gives none", async () => {
    const addTime = "2020-08-05 16:15:15.852059+05:30";
    data.recordings = [
      recordingAt("missing", 0, { recording_start_ms: undefined, add_time: addTime }),
      recordingAt("unreadable", 0, { recording_start_ms: "soon", add_time: addTime }),
    ];

    const recordings = await source.listRecordings(
      { from: new Date("2020-08-05"), before: new Date("2020-08-06") },
      never(),
    );

    assert.deepEqual(
      recordings.map(({ id, startedAt }) => [id, startedAt?.toISOString()]),
      [
        ["missing", "2020-08-05T10:45:15.852Z"],
        ["unreadable", "2020-08-05T10:45:15.852Z"],
      ],
    );
  });

  it("includes a recording without a readable time", async () => {
    const answered = [undefined, "yesterday", "2026-12-01 10:00:00"].map((addTime, index) => ({
      recording_id: `recording-${index}`,
      add_time: addTime,
    }));
    plivo.answerNext((response) =>
      response.end(JSON.stringify({ meta: { total_count: answered.length }, objects: answered })),
    );

    const recordings = await source.listRecordings(
      { from: new Date("2026-12-01"), before: new Date("2026-12-02") },
      never(),
    );

    assert.deepEqual(
      recordings.map(({ id, startedAt }) => [id, startedAt]),
      [
        ["recording-0", null],
        ["recording-1", null],
        ["recording-2", null],
      ],
    );
  });

  it("is read page by page, for everything added until a day after the range", async () => {
    data.recordings = manyRecordings(45);

    const ids = await listIds("2026-11-30T18:30:00.750Z", "2026-12-02T18:30:00Z");

    assert.deepEqual(new Set(ids), new Set(data.recordings.map((recording) => recording.recording_id)));
    assert.equal(ids.length, 45);
    assert.deepEqual(
      queriesTo("Recording"),
      ["0", "20", "40"].map((offset) => ({
        add_time__gte: "2026-11-30 18:30:00",
        add_time__lt: "2026-12-03 18:30:00",
        limit: "20",
        offset,
      })),
    );
    assert.deepEqual(new Set(plivo.requests.map((request) => request.authorization)), new Set([authorization]));
  });

  it("isn't asked for a time that hasn't come yet", async () => {
    mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-02T09:00:00Z") });

    await listIds("2026-12-01T00:00:00Z", "2026-12-02T08:00:00Z");
    await listIds("2026-12-03T00:00:00Z", "2026-12-04T00:00:00Z");

    assert.deepEqual(
      queriesTo("Recording").map((query) => [query.add_time__gte, query.add_time__lt]),
      [["2026-12-01 00:00:00", "2026-12-02 09:00:00"]],
    );
  });

  it("is asked for in parts of 7 days that leave nothing out", async () => {
    const from = Date.parse("2026-10-01T00:00:00Z");
    data.recordings = [0, weekInMs - 1_000, weekInMs, 2 * weekInMs, 19 * dayInMs].map((offset, index) =>
      recordingAt(`recording-${index}`, from + offset, { add_time: toPlivoTime(from + offset) }),
    );

    const ids = await listIds(new Date(from), new Date(from + 20 * dayInMs));

    assert.deepEqual(ids.sort(), ["recording-0", "recording-1", "recording-2", "recording-3", "recording-4"]);
    assert.deepEqual(
      queriesTo("Recording").map((query) => [query.add_time__gte, query.add_time__lt]),
      [
        ["2026-10-01 00:00:00", "2026-10-08 00:00:00"],
        ["2026-10-08 00:00:00", "2026-10-15 00:00:00"],
        ["2026-10-15 00:00:00", "2026-10-22 00:00:00"],
      ],
    );
  });

  it("holds the recordings that started in the range, whenever Plivo added them", async () => {
    // 1 December in India.
    const from = "2026-11-30T18:30:00Z";
    const before = "2026-12-01T18:30:00Z";
    data.recordings = [
      recordingAt("started before", "2026-11-30T18:29:59Z", { add_time: "2026-11-30 18:40:00.000000+00:00" }),
      recordingAt("started first", from),
      recordingAt("added after midnight", "2026-12-01T18:20:00Z", { add_time: "2026-12-01 18:35:00.000000+00:00" }),
      recordingAt("started after", before),
    ];

    assert.deepEqual((await listIds(from, before)).sort(), ["added after midnight", "started first"]);
  });

  it("misses nothing and holds nothing twice when a recording is added between two pages", async () => {
    const older = manyRecordings(45);
    const added = recordingAt("added", "2026-12-01T12:00:00Z");
    readData = () => ({ numbers: [], recordings: plivo.requests.length === 1 ? older : [...older, added] });

    const ids = await listIds("2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z");

    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(
      ids.filter((id) => id !== "added").sort(),
      older.map((recording) => recording.recording_id).sort(),
    );
  });

  it("is read four pages at a time after the first, each page once", async () => {
    const recordings = manyRecordings(230);
    let open = 0;
    const openAtOnce: number[] = [];
    readData = async () => {
      open += 1;
      openAtOnce.push(open);
      await delay(50);
      open -= 1;
      return { numbers: [], recordings };
    };

    const ids = await listIds("2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z");

    assert.deepEqual(ids.sort(), recordings.map((recording) => recording.recording_id).sort());
    assert.deepEqual(
      queriesTo("Recording").map(({ offset }) => offset),
      Array.from({ length: 12 }, (_, page) => String(page * 20)),
    );
    assert.deepEqual(openAtOnce.slice(0, 2), [1, 1]);
    assert.equal(Math.max(...openAtOnce), 4);
  });

  it("misses nothing when a recording is added between two pages that are read together", async () => {
    const older = manyRecordings(45);
    const added = recordingAt("added", "2026-12-01T12:00:00Z");
    // The last page is answered as it was before, and the page in front of it as it is afterwards.
    readData = () => {
      const isBefore = askedOffset() === "0" || (askedOffset() === "40" && plivo.requests.length <= 3);
      return { numbers: [], recordings: isBefore ? older : [...older, added] };
    };

    const ids = await listIds("2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z");

    assert.deepEqual(
      ids.filter((id) => id !== "added").sort(),
      older.map((recording) => recording.recording_id).sort(),
    );
  });

  it("is read on when it has grown by a page", async () => {
    const older = manyRecordings(60);
    const added = recordingAt("added", "2026-12-01T12:00:00Z");
    // Only the last page of those that are read together shows it.
    readData = () => ({ numbers: [], recordings: Number(askedOffset()) < 40 ? older : [...older, added] });

    const ids = await listIds("2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z");

    assert.deepEqual(ids.sort(), older.map((recording) => recording.recording_id).sort());
    assert.deepEqual(queriesTo("Recording").map(({ offset }) => offset), ["0", "20", "40", "60"]);
  });

  it("misses nothing when Plivo hands out smaller pages than it is asked for", async () => {
    data.recordings = manyRecordings(95);
    const { fetch } = globalThis;
    mock.method(globalThis, "fetch", (input: string | URL, init?: RequestInit) => {
      const url = new URL(input);
      url.searchParams.set("limit", "10");
      return fetch(url, init);
    });

    const ids = await listIds("2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z");

    assert.deepEqual(ids.sort(), data.recordings.map((recording) => recording.recording_id).sort());
  });

  it("ends at an empty page, even if Plivo counts more recordings than it hands out", async () => {
    const recordings = manyRecordings(20);
    const answerWith = (objects: unknown[]) => (response: ServerResponse) =>
      void response.end(JSON.stringify({ meta: { total_count: 21 }, objects }));
    plivo.answerNext((response) => {
      plivo.answerNext(answerWith([]));
      answerWith(recordings)(response);
    });

    const ids = await listIds("2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z");

    assert.deepEqual(ids, recordings.map((recording) => recording.recording_id));
    assert.equal(plivo.requests.length, 2);
  });
});

describe("the audio", () => {
  const redirectTo = (location: string): Response => new Response(null, { status: 302, headers: { location } });

  it("arrives as Plivo has it", async () => {
    const audio = Buffer.from(Array.from({ length: 300_000 }, (_, index) => index % 251));
    data.recordings = [recordingAt("recording-1", "2026-12-01T10:00:00Z", { audio })];
    const [recording] = await source.listRecordings(
      { from: new Date("2026-12-01"), before: new Date("2026-12-02") },
      never(),
    );

    const { stream, contentType } = await source.openAudio(recording!, never());

    assert.ok(audio.equals(await buffer(stream)));
    assert.equal(contentType, "audio/mpeg");
    assert.equal(plivo.requests.at(-1)?.authorization, undefined);
  });

  it("is asked for over https, and only Plivo gets the password", async () => {
    for (const [address, sentTo, password] of [
      ["https://media.plivo.com/a.mp3", "https://media.plivo.com/a.mp3", authorization],
      ["http://media.plivo.com/a.mp3", "https://media.plivo.com/a.mp3", authorization],
      ["https://plivo.com/a.mp3", "https://plivo.com/a.mp3", authorization],
      ["http://s3.amazonaws.com/bucket/a.mp3", "https://s3.amazonaws.com/bucket/a.mp3", null],
      ["https://bucket.s3.amazonaws.com/a.mp3?x=plivo.com", "https://bucket.s3.amazonaws.com/a.mp3?x=plivo.com", null],
    ] as const) {
      const sent = replaceFetch();

      const { stream } = await source.openAudio(audioAt(address), never());

      assert.equal((await buffer(stream)).toString(), "audio");
      assert.deepEqual(sent, [{ url: sentTo, authorization: password }]);
      mock.restoreAll();
    }
  });

  it("isn't asked for anywhere else", async () => {
    const sent = replaceFetch();

    for (const address of [
      "https://example.com/a.mp3",
      "https://notplivo.com/a.mp3",
      "https://plivo.com.example.com/a.mp3",
      "https://plivo.com@example.com/a.mp3",
      "https://notamazonaws.com/a.mp3",
      "http://127.0.0.1/a.mp3",
      "http://169.254.169.254/a.mp3",
      "ftp://media.plivo.com/a.mp3",
    ]) {
      await assert.rejects(source.openAudio(audioAt(address), never()), isSourceError(null, address));
    }

    await assert.rejects(source.openAudio(audioAt("not an address"), never()), isSourceError(null));
    assert.deepEqual(sent, []);
  });

  it("can be moved, but the password doesn't go along to another host", async () => {
    const sent = replaceFetch(
      redirectTo("/b.mp3"),
      redirectTo("http://bucket.s3.amazonaws.com/c.mp3"),
    );

    const { stream } = await source.openAudio(audioAt("https://media.plivo.com/a.mp3"), never());

    assert.equal((await buffer(stream)).toString(), "audio");
    assert.deepEqual(sent, [
      { url: "https://media.plivo.com/a.mp3", authorization },
      { url: "https://media.plivo.com/b.mp3", authorization },
      { url: "https://bucket.s3.amazonaws.com/c.mp3", authorization: null },
    ]);
  });

  it("isn't followed to a host that is refused, nor in a circle", async () => {
    const moved = replaceFetch(redirectTo("https://example.com/a.mp3"));
    await assert.rejects(
      source.openAudio(audioAt("https://media.plivo.com/a.mp3"), never()),
      isSourceError(null, "https://example.com/a.mp3"),
    );
    assert.equal(moved.length, 1);
    mock.restoreAll();

    const circle = replaceFetch(...Array.from({ length: 50 }, () => redirectTo("/a.mp3")));
    await assert.rejects(source.openAudio(audioAt("https://media.plivo.com/a.mp3"), never()), isSourceError(302));
    assert.ok(circle.length < 10);
  });

  for (const connection of ["keep-alive", "close"]) {
    it(`fails when it ends too early (connection: ${connection})`, async () => {
      plivo.answerNext((response) => {
        response.writeHead(200, { "content-length": 1_000, connection });
        response.write("audio", () => response.destroy());
      });

      const { stream } = await source.openAudio(audioAt(`${plivo.url}/a.mp3`), never());

      await assert.rejects(buffer(stream));
    });
  }

  it("is refused when it is empty, or when its end couldn't be told from a lost connection", async () => {
    plivo.answerNext((response) => response.writeHead(200, { "content-length": 0 }).end());
    await assert.rejects(source.openAudio(audioAt(`${plivo.url}/a.mp3`), never()), isSourceError(null));

    plivo.answerNext((response) => {
      response.useChunkedEncodingByDefault = false;
      response.writeHead(200, { connection: "close" }).end("audio");
    });
    await assert.rejects(source.openAudio(audioAt(`${plivo.url}/a.mp3`), never()), isSourceError(null));
  });

  it("may come in chunks", async () => {
    plivo.answerNext((response) => response.writeHead(200, { "transfer-encoding": "chunked" }).end("audio"));

    const { stream } = await source.openAudio(audioAt(`${plivo.url}/a.mp3`), never());

    assert.equal((await buffer(stream)).toString(), "audio");
  });

  it("is refused with any other status than 200", async () => {
    for (const status of [204, 206, 401, 403, 404, 500]) {
      plivo.answerNext((response) => response.writeHead(status, status === 204 ? {} : { "content-length": 5 }).end("audio"));
      await assert.rejects(source.openAudio(audioAt(`${plivo.url}/a.mp3`), never()), isSourceError(status));
    }
  });
});

describe("a request that fails", () => {
  const requests = {
    numbers: (signal: AbortSignal) => source.listOwnNumbers(signal),
    recordings: (signal: AbortSignal) =>
      source.listRecordings({ from: new Date("2026-12-01"), before: new Date("2026-12-02") }, signal),
    audio: (signal: AbortSignal) => source.openAudio(audioAt(`${plivo.url}/a.mp3`), signal),
  };

  /** Resolves when the next request has arrived. `answer` can leave it without one. */
  const nextRequest = (answer: (response: ServerResponse) => void = () => undefined): Promise<void> =>
    new Promise((resolve) => {
      plivo.answerNext((response) => {
        answer(response);
        resolve();
      });
    });

  for (const [name, send] of Object.entries(requests)) {
    it(`tells the status and nothing else (${name})`, async () => {
      for (const status of [401, 404, 429, 500]) {
        plivo.answerNext((response) => response.writeHead(status).end(`${plivo.url} ${authToken}`));
        await assert.rejects(send(never()), isSourceError(status));
      }
    });

    it(`fails when the connection is lost (${name})`, async () => {
      plivo.answerNext((response) => response.destroy());
      await assert.rejects(send(never()), isSourceError(null));
    });

    it(`fails after 15 seconds without an answer (${name})`, async () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      const arrived = nextRequest();
      let isSettled = false;
      const failed = assert.rejects(
        send(never()).finally(() => {
          isSettled = true;
        }),
        isSourceError(null),
      );
      await arrived;

      mock.timers.tick(14_999);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(isSettled, false);

      mock.timers.tick(1);
      await failed;
    });

    it(`ends with the caller's own reason (${name})`, async () => {
      const controller = new AbortController();
      const reason = new Error("The time is up.");
      const arrived = nextRequest();
      const failed = assert.rejects(send(controller.signal), (error) => error === reason);
      await arrived;

      controller.abort(reason);
      await failed;
    });
  }

  for (const end of ["a failure", "the caller's signal"]) {
    it(`ends the pages that are read together at once, and asks for no more, after ${end}`, async () => {
      const { fetch } = globalThis;
      let open = 0;
      mock.method(globalThis, "fetch", async (...input: Parameters<typeof fetch>) => {
        open += 1;
        return fetch(...input).finally(() => (open -= 1));
      });
      const recordings = manyRecordings(200);
      const controller = new AbortController();
      const reason = new Error("The time is up.");
      readData = () => {
        if (askedOffset() === "0") {
          return { numbers: [], recordings };
        }

        if (plivo.requests.length === 5) {
          if (end === "a failure") {
            throw new Error("The fake answers 500.");
          }

          controller.abort(reason);
        }

        return new Promise<never>(() => undefined);
      };

      await assert.rejects(
        requests.recordings(controller.signal),
        end === "a failure" ? isSourceError(500) : (error) => error === reason,
      );
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(open, 0);
      await delay(50);
      assert.equal(plivo.requests.length, 5);
    });
  }

  it("fails when a page isn't what Plivo sends", async () => {
    for (const body of ["<html></html>", "null", "{}", '{"meta":{"total_count":1}}', '{"objects":[]}', '{"meta":{"total_count":1},"objects":[null]}']) {
      plivo.answerNext((response) => response.end(body));
      await assert.rejects(requests.recordings(never()), isSourceError(null), body);
    }
  });

  it("doesn't follow a redirect of the list", async () => {
    plivo.answerNext((response) => response.writeHead(302, { location: "/elsewhere" }).end());
    await assert.rejects(requests.numbers(never()), isSourceError(302));
    assert.equal(plivo.requests.length, 1);
  });

  it("counts a page that stops halfway as no answer", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const arrived = nextRequest((response) => void response.write('{"meta":'));
    const failed = assert.rejects(requests.recordings(never()), isSourceError(null));
    await arrived;

    // The first part of the page has to be there, so that only its rest is missing.
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(15_000);
    await failed;
  });

  it("doesn't limit the time of audio that has begun, but ends it with the caller's signal", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    let answer: ServerResponse | undefined;
    const begin = (response: ServerResponse): void => {
      answer = response;
      response.writeHead(200, { "content-length": 10 }).write("first");
    };

    plivo.answerNext(begin);
    const { stream: slow } = await requests.audio(never());
    mock.timers.tick(10 * minuteInMs);
    answer!.end("later");
    assert.equal((await buffer(slow)).toString(), "firstlater");

    plivo.answerNext(begin);
    const controller = new AbortController();
    const { stream: stopped } = await requests.audio(controller.signal);
    const closed = once(answer!, "close");
    const failed = assert.rejects(buffer(stopped));
    controller.abort(new Error("The time is up."));
    await failed;
    await closed;
  });
});
