import {
  callRecordTimeZone,
  formatCalendarDate,
  getCalendarDateInTimeZone,
} from "../call-record/call-record-sync.js";
import { toDurationMs } from "../call-record/call-record-storage.js";
import type { SourceRecording } from "./recording-source.js";

export type SkipReason =
  | "invalid_id"
  | "unsupported_format"
  | "no_start_time"
  | "not_an_indian_number"
  | "no_own_number"
  | "only_own_numbers";

export type RecordingObject = { callId: string; path: string; recordedAt: Date; durationMs: number | null };

const idPattern = /^[A-Za-z0-9-]{1,64}$/;
const formats = new Set(["mp3", "wav"]);

/**
 * The ten digits after 91. A number without 91 isn't read, unlike in normalizeIndianPhoneNumber:
 * it could be a foreign one.
 */
export const toIndianNumber = (value: string | null): string | null =>
  /^\+?91(\d{10})$/.exec(value ?? "")?.[1] ?? null;

/** ownIndianNumbers: ten digits each, made with toIndianNumber. */
export const toRecordingObject = (
  { id, from, to, format, startedAt, durationMs }: SourceRecording,
  ownIndianNumbers: ReadonlySet<string>,
): RecordingObject | { skipped: SkipReason } => {
  if (!idPattern.test(id)) {
    return { skipped: "invalid_id" };
  }

  if (!formats.has(format)) {
    return { skipped: "unsupported_format" };
  }

  if (startedAt === null) {
    return { skipped: "no_start_time" };
  }

  const caller = toIndianNumber(from);
  const receiver = toIndianNumber(to);

  if (caller === null || receiver === null) {
    return { skipped: "not_an_indian_number" };
  }

  const isFromOwnNumber = ownIndianNumbers.has(caller);

  if (isFromOwnNumber === ownIndianNumbers.has(receiver)) {
    return { skipped: isFromOwnNumber ? "only_own_numbers" : "no_own_number" };
  }

  const direction = isFromOwnNumber ? "outgoing" : "incoming";
  const day = formatCalendarDate(getCalendarDateInTimeZone(callRecordTimeZone, startedAt)).replaceAll("-", "/");

  return {
    callId: id,
    path: `call-recordings/${direction}/${day}/${id}__${caller}__${receiver}.${format}`,
    recordedAt: startedAt,
    durationMs: toDurationMs(durationMs),
  };
};
