import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** A recording as Plivo writes it, and its audio. Without `recording_url` the audio is served by this server. */
export type FakePlivoRecording = {
  recording_id: string;
  /** For example 2026-12-29 08:15:15.852059+00:00 */
  add_time: string;
  recording_format?: string;
  recording_url?: string;
  audio?: Uint8Array | string;
  [field: string]: unknown;
};

export type FakePlivoData = { numbers: string[]; recordings: FakePlivoRecording[] };

export type FakePlivo = {
  url: string;
  requests: { url: URL; authorization: string | undefined }[];
  /** Answers the next request in place of the server. */
  answerNext(answer: (response: ServerResponse) => void): void;
  /** Forgets the recorded requests and an answer that wasn't used. */
  reset(): void;
  close(): Promise<void>;
};

const dayInMs = 24 * 60 * 60_000;
const largestPage = 20;
const longestRangeInDays = 30;

const sendJson = (response: ServerResponse, statusCode: number, value: unknown): void => {
  response.writeHead(statusCode, { "content-type": "application/json" }).end(JSON.stringify(value));
};

const readFilterTime = (value: string | null): number =>
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value ?? "") ? Date.parse(`${value!.replace(" ", "T")}Z`) : NaN;

const readAddTime = ({ add_time: addTime }: FakePlivoRecording): number => Date.parse(addTime.replace(" ", "T"));

const sendPage = (response: ServerResponse, { searchParams }: URL, objects: unknown[]): void => {
  const limit = Number(searchParams.get("limit") ?? largestPage);
  const offset = Number(searchParams.get("offset") ?? 0);

  if (limit > largestPage) {
    return sendJson(response, 400, { error: "The limit is too large." });
  }

  return sendJson(response, 200, {
    api_id: "fake",
    meta: { limit, offset, total_count: objects.length },
    objects: objects.slice(offset, offset + limit),
  });
};

/**
 * A small stand-in for Plivo, for the tests and for work on this computer. `readData` is called on each request.
 * Port 0 picks a free port.
 */
export const startFakePlivo = async (
  port: number,
  readData: () => FakePlivoData | Promise<FakePlivoData>,
): Promise<FakePlivo> => {
  const requests: FakePlivo["requests"] = [];
  let nextAnswer: ((response: ServerResponse) => void) | null = null;

  const listRecordings = (response: ServerResponse, url: URL, account: string, recordings: FakePlivoRecording[]) => {
    const from = readFilterTime(url.searchParams.get("add_time__gte"));
    const before = readFilterTime(url.searchParams.get("add_time__lt"));

    if (!(before - from <= longestRangeInDays * dayInMs)) {
      return sendJson(response, 400, { error: "The time range is missing, unreadable or too long." });
    }

    const found = recordings
      .filter((recording) => readAddTime(recording) >= from && readAddTime(recording) < before)
      .sort((first, second) => readAddTime(second) - readAddTime(first))
      .map(({ audio: _audio, ...recording }) => ({
        recording_format: "mp3",
        recording_url: `${fakeUrl}/v1/Account/${account}/Recording/${recording.recording_id}.mp3`,
        ...recording,
      }));

    return sendPage(response, url, found);
  };

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      const { authorization } = request.headers;
      requests.push({ url, authorization });

      if (nextAnswer !== null) {
        const answer = nextAnswer;
        nextAnswer = null;
        return answer(response);
      }

      const { numbers, recordings } = await readData();
      const [, account = "", kind, file] = /^\/v1\/Account\/([^/]+)\/(Number|Recording)\/([^/]*)$/.exec(url.pathname) ?? [];

      // As Plivo does by default, the audio is served to everyone.
      if (kind === "Recording" && file) {
        const audio = recordings.find(({ recording_id: id }) => file === `${id}.mp3`)?.audio;
        return audio === undefined
          ? sendJson(response, 404, { error: "not found" })
          : response.writeHead(200, { "content-type": "audio/mpeg", "content-length": Buffer.byteLength(audio) }).end(audio);
      }

      const [user, password] = Buffer.from(authorization?.replace(/^Basic /, "") ?? "", "base64").toString().split(":");

      if (user !== account || !password) {
        return sendJson(response, 401, { error: "The account or the password is wrong." });
      }

      return kind === "Number"
        ? sendPage(response, url, numbers.map((number) => ({ number })))
        : listRecordings(response, url, account, recordings);
    } catch (error) {
      return sendJson(response, 500, { error: error instanceof Error ? error.message : "The request failed." });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(port, "127.0.0.1", resolve);
  });

  const fakeUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url: fakeUrl,
    requests,
    answerNext: (answer) => {
      nextAnswer = answer;
    },
    reset: () => {
      requests.length = 0;
      nextAnswer = null;
    },
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
};
