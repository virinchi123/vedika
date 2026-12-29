import type { Readable } from "node:stream";

export type SourceRecording = {
  id: string;
  /** Only for the report on older recordings, like `durationMs`. */
  callId: string | null;
  from: string | null;
  to: string | null;
  format: string;
  startedAt: Date | null;
  durationMs: number | null;
  audioUrl: string;
};

/**
 * What the fetch needs from a phone provider. A request that `signal` ends throws the reason of
 * `signal`. Any other request that fails throws a `RecordingSourceError`.
 */
export interface RecordingSource {
  /** As the provider writes them, for example 919876500001. */
  listOwnNumbers(signal: AbortSignal): Promise<string[]>;
  /** Those that started in the range, `before` not included, and those without a start time. */
  listRecordings(range: { from: Date; before: Date }, signal: AbortSignal): Promise<SourceRecording[]>;
  /** The stream fails when the audio ends too early. */
  openAudio(recording: SourceRecording, signal: AbortSignal): Promise<{ stream: Readable; contentType: string }>;
}

/** Holds no address, password or cause, so it can be logged. `status` is null when there was no usable answer. */
export class RecordingSourceError extends Error {
  constructor(readonly status: number | null) {
    super(
      status === null
        ? "The recording provider gave no usable answer."
        : `The recording provider answered with status ${status}.`,
    );
    this.name = "RecordingSourceError";
  }
}
