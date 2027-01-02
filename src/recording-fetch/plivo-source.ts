import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";

import { RecordingSourceError, type RecordingSource, type SourceRecording } from "./recording-source.js";

const answerTimeoutMs = 15_000;
const largestPage = 20;
// Far below the 300 requests in 5 seconds that Plivo allows.
const pagesAtOnce = 4;
const mostRedirects = 3;
const dayInMs = 24 * 60 * 60_000;
// Plivo refuses more than 30 days.
const longestRangeMs = 7 * dayInMs;
// Plivo filters by the time it stored a recording, which is after the call.
const longestDelayOfStoringMs = dayInMs;

type Page = { meta: { total_count: number }; objects: Record<string, unknown>[] };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const isPage = (value: unknown): value is Page =>
  isObject(value) &&
  isObject(value.meta) &&
  typeof value.meta.total_count === "number" &&
  Array.isArray(value.objects) &&
  value.objects.every(isObject);

const isAtOrBelow = (domain: string, { hostname }: URL): boolean =>
  hostname === domain || hostname.endsWith(`.${domain}`);

const floorToSecond = (time: number): number => Math.floor(time / 1_000) * 1_000;

/** YYYY-MM-DD HH:MM:SS in UTC */
const toFilterTime = (time: number): string => new Date(time).toISOString().slice(0, 19).replace("T", " ");

const readText = (value: unknown): string | null =>
  typeof value === "string" || typeof value === "number" ? String(value) : null;

/** For example "1407235163907.00000". */
const readMilliseconds = (value: unknown): number | null => {
  const text = readText(value) ?? "";
  return /^\d+(\.\d+)?$/.test(text) ? Math.trunc(Number(text)) : null;
};

const toDate = (time: number): Date | null => {
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? null : date;
};

/** For example "2020-08-05 16:15:15.852059+05:30". Without a time zone the time could be hours off, so it isn't used. */
const readAddTime = (value: unknown): Date | null => {
  const [, day, time, zone] =
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?)\d*(Z|[+-]\d{2}:\d{2})$/.exec(readText(value) ?? "") ?? [];
  return day === undefined ? null : toDate(Date.parse(`${day}T${time}${zone}`));
};

const toSourceRecording = (recording: Record<string, unknown>): SourceRecording => {
  const startMs = readMilliseconds(recording.recording_start_ms);

  return {
    id: readText(recording.recording_id) ?? "",
    callId: readText(recording.call_uuid),
    from: readText(recording.from_number),
    to: readText(recording.to_number),
    format: readText(recording.recording_format) ?? "",
    startedAt: (startMs ? toDate(startMs) : null) ?? readAddTime(recording.add_time),
    durationMs: readMilliseconds(recording.recording_duration_ms),
    audioUrl: readText(recording.recording_url) ?? "",
  };
};

/** Ends an answer that isn't read, so its connection doesn't stay open. */
const refuse = (response: Response, status: number | null = response.status): RecordingSourceError => {
  void response.body?.cancel().catch(() => undefined);
  return new RecordingSourceError(status);
};

export class PlivoRecordingSource implements RecordingSource {
  private readonly accountUrl: string;
  private readonly authorization: string;
  private readonly isTrustedAudioUrl: (url: URL) => boolean;

  /** `isTrustedAudioUrl` is for tests: an address that it accepts is used as it is. */
  constructor({
    authId,
    authToken,
    apiBaseUrl = "https://api.plivo.com",
    isTrustedAudioUrl = () => false,
  }: {
    authId: string;
    authToken: string;
    apiBaseUrl?: string;
    isTrustedAudioUrl?: (url: URL) => boolean;
  }) {
    this.accountUrl = `${apiBaseUrl}/v1/Account/${encodeURIComponent(authId)}`;
    this.authorization = `Basic ${Buffer.from(`${authId}:${authToken}`).toString("base64")}`;
    this.isTrustedAudioUrl = isTrustedAudioUrl;
  }

  async listOwnNumbers(signal: AbortSignal): Promise<string[]> {
    const numbers = await this.readAll("Number", { services: "voice" }, signal);
    return numbers.map(({ number }) => readText(number)).filter((number) => number !== null);
  }

  async listRecordings({ from, before }: { from: Date; before: Date }, signal: AbortSignal): Promise<SourceRecording[]> {
    const addedBefore = floorToSecond(Math.min(before.getTime() + longestDelayOfStoringMs, Date.now()));
    // By id, because a recording that is added meanwhile moves the others to a later page.
    const recordings = new Map<string, SourceRecording>();

    for (let start = floorToSecond(from.getTime()); start < addedBefore; start += longestRangeMs) {
      const filter = {
        add_time__gte: toFilterTime(start),
        add_time__lt: toFilterTime(Math.min(start + longestRangeMs, addedBefore)),
      };

      for (const recording of (await this.readAll("Recording", filter, signal)).map(toSourceRecording)) {
        recordings.set(recording.id, recording);
      }
    }

    return [...recordings.values()].filter(
      ({ startedAt }) => startedAt === null || (startedAt >= from && startedAt < before),
    );
  }

  async openAudio({ audioUrl }: SourceRecording, signal: AbortSignal): Promise<{ stream: Readable; contentType: string }> {
    let url = this.toAllowedAudioUrl(audioUrl);
    const passwordHost = isAtOrBelow("plivo.com", url) ? url.host : null;

    // Redirects are followed here, so that each address is checked first.
    for (let redirects = 0; ; redirects += 1) {
      const answer = await this.request(
        url,
        url.host === passwordHost ? { authorization: this.authorization } : {},
        signal,
        (response): URL | { stream: Readable; contentType: string } => {
          const location = response.headers.get("location");

          if (response.status >= 300 && response.status < 400 && location !== null && redirects < mostRedirects) {
            refuse(response);
            return this.toAllowedAudioUrl(location, url);
          }

          if (response.status !== 200) {
            throw refuse(response);
          }

          // Without either of them, a lost connection would look like the end of the audio.
          const hasKnownEnd =
            Number(response.headers.get("content-length")) > 0 ||
            response.headers.get("transfer-encoding") === "chunked";

          if (response.body === null || !hasKnownEnd) {
            throw refuse(response, null);
          }

          return {
            stream: Readable.fromWeb(response.body as ReadableStream),
            contentType: response.headers.get("content-type") ?? "application/octet-stream",
          };
        },
      );

      if (!(answer instanceof URL)) {
        return answer;
      }

      url = answer;
    }
  }

  private toAllowedAudioUrl(address: string, base?: URL): URL {
    const url = URL.canParse(address, base) ? new URL(address, base) : null;

    if (url !== null && this.isTrustedAudioUrl(url)) {
      return url;
    }

    if (
      url === null ||
      !["http:", "https:"].includes(url.protocol) ||
      !(isAtOrBelow("plivo.com", url) || isAtOrBelow("amazonaws.com", url))
    ) {
      throw new RecordingSourceError(null);
    }

    url.protocol = "https:";
    return url;
  }

  /** An object can be there twice when others are added meanwhile. */
  private async readAll(
    kind: "Number" | "Recording",
    filter: Record<string, string>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>[]> {
    const objects: Record<string, unknown>[] = [];

    // The first page tells how many there are. The others are read a few at a time.
    let offsets = [0];

    while (offsets.length > 0) {
      const pages = await this.readPages(kind, filter, offsets, signal);
      let total = 0;

      for (const [index, page] of pages.entries()) {
        // Something could be missing between this page and the one in front of it: that one ended elsewhere, or it was
        // answered later and an addition had moved it. This page is read again.
        if (index > 0 && (page.meta.total_count < total || offsets[index] !== objects.length)) {
          break;
        }

        if (page.objects.length === 0) {
          return objects;
        }

        objects.push(...page.objects);
        total = page.meta.total_count;
      }

      offsets = Array.from({ length: pagesAtOnce }, (_, index) => objects.length + index * largestPage).filter(
        (offset) => offset < total,
      );
    }

    return objects;
  }

  /** The first failure ends the other requests. */
  private async readPages(
    kind: "Number" | "Recording",
    filter: Record<string, string>,
    offsets: number[],
    signal: AbortSignal,
  ): Promise<Page[]> {
    const failure = new AbortController();
    const eitherSignal = AbortSignal.any([signal, failure.signal]);

    try {
      return await Promise.all(offsets.map((offset) => this.readPage(kind, filter, offset, eitherSignal)));
    } catch (error) {
      failure.abort();
      throw error;
    }
  }

  private readPage(
    kind: "Number" | "Recording",
    filter: Record<string, string>,
    offset: number,
    signal: AbortSignal,
  ): Promise<Page> {
    const query = new URLSearchParams({ ...filter, limit: String(largestPage), offset: String(offset) });

    return this.request(
      new URL(`${this.accountUrl}/${kind}/?${query}`),
      { authorization: this.authorization },
      signal,
      async (response) => {
        if (response.status !== 200) {
          throw refuse(response);
        }

        const value: unknown = await response.json();

        if (!isPage(value)) {
          throw new RecordingSourceError(null);
        }

        return value;
      },
    );
  }

  /** `read` belongs to the wait for the answer. A stream that it returns can take longer. */
  private async request<Result>(
    url: URL,
    headers: Record<string, string>,
    signal: AbortSignal,
    read: (response: Response) => Result | Promise<Result>,
  ): Promise<Result> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), answerTimeoutMs);

    try {
      return await read(
        await fetch(url, { headers, redirect: "manual", signal: AbortSignal.any([signal, timeout.signal]) }),
      );
    } catch (error) {
      signal.throwIfAborted();
      // The original error isn't kept as the cause: it can name the address.
      throw error instanceof RecordingSourceError ? error : new RecordingSourceError(null);
    } finally {
      clearTimeout(timer);
    }
  }
}
