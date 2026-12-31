import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { RecordingSource, SourceRecording } from "../src/recording-fetch/recording-source.js";
import type { RecordingStore } from "../src/recording-fetch/recording-store.js";

export const own = "9876500001";
export const customer = "9876500010";

/** The higher the number, the older the call. */
export const createRecording = (number: number, fields: Partial<SourceRecording> = {}): SourceRecording => ({
  id: `recording-${number}`,
  callId: `call-uuid-${number}`,
  from: `91${customer}`,
  to: `91${own}`,
  format: "mp3",
  startedAt: new Date(Date.parse("2026-12-29T10:00:00.250Z") - number * 60_000),
  durationMs: 60_000,
  audioUrl: `https://media.plivo.com/link-${number}.mp3`,
  ...fields,
});

export class MemorySource implements RecordingSource {
  readonly opened: { id: string; stream: Readable }[] = [];
  readonly audio = new Map<string, () => Readable>();
  beforeOpening = async (): Promise<void> => {};

  constructor(readonly recordings: SourceRecording[]) {}

  async listOwnNumbers(): Promise<string[]> {
    return ["919876500001", "+919876500002", "6591234567"];
  }

  async listRecordings(): Promise<SourceRecording[]> {
    return this.recordings;
  }

  async openAudio({ id }: SourceRecording, signal: AbortSignal): Promise<{ stream: Readable; contentType: string }> {
    signal.throwIfAborted();
    const stream = this.audio.get(id)?.() ?? Readable.from([Buffer.from(`audio of ${id}`)]);
    this.opened.push({ id, stream });
    await this.beforeOpening();
    return { stream, contentType: "audio/mpeg" };
  }
}

export class MemoryStore implements RecordingStore {
  readonly files = new Map<
    string,
    { audio: string; contentType: string; recordedAt: Date; durationMs: number | null }
  >();
  afterSaving = async (_path: string, _recordedAt: Date, _durationMs: number | null): Promise<void> => {};

  async save({
    path,
    recordedAt,
    durationMs,
    contentType,
    audio,
    signal,
  }: Parameters<RecordingStore["save"]>[0]): Promise<"saved" | "already there"> {
    const chunks: Buffer[] = [];
    const collect = new Writable({
      write: (chunk: Buffer, _encoding, done) => {
        chunks.push(chunk);
        done();
      },
    });
    await pipeline(audio, collect, { signal });

    if (this.files.has(path)) {
      return "already there";
    }

    this.files.set(path, { audio: Buffer.concat(chunks).toString(), contentType, recordedAt, durationMs });
    await this.afterSaving(path, recordedAt, durationMs);
    return "saved";
  }
}
