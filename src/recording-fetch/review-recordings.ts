import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  findImportedCallIds,
  logProviderFailure,
  readFromProvider,
  separateUsable,
  type UsableRecording,
} from "./fetch-recordings.js";
import type { SkipReason } from "./recording-object.js";
import type { RecordingSource } from "./recording-source.js";

const skipLabels: Record<SkipReason, string> = {
  invalid_id: "id can't be used",
  unsupported_format: "format not supported",
  no_start_time: "no start time",
  not_an_indian_number: "not between Indian numbers",
  no_own_number: "none of the own numbers",
  only_own_numbers: "only own numbers",
};

const countEach = (values: string[]): Map<string, number> => {
  const counts = new Map<string, number>();
  values.forEach((value) => counts.set(value, (counts.get(value) ?? 0) + 1));
  return counts;
};

// The provider writes the format. Anything that doesn't look like one could be a number or a link.
const getFormatName = (format: string): string => (/^[a-z][a-z0-9]{1,4}$/i.test(format) ? format : "other");

const tryAudio = async (
  usable: UsableRecording[],
  source: RecordingSource,
  signal: AbortSignal,
): Promise<"yes" | "no" | "none to try"> => {
  const [first, ...others] = usable;

  if (first === undefined) {
    return "none to try";
  }

  const newest = others.reduce(
    (latest, other) => (other.object.recordedAt > latest.object.recordedAt ? other : latest),
    first,
  );

  try {
    const { stream } = await source.openAudio(newest.recording, signal);
    await pipeline(stream, new Writable({ write: (_bytes, _encoding, done) => done() }), { signal });
    return "yes";
  } catch (error) {
    signal.throwIfAborted();
    logProviderFailure("audio", error);
    return "no";
  }
};

/** Counts what a fetch of the range would find, without writing anything. No line holds a number, an id or a link. */
export const reviewRecordings = async ({
  source,
  range,
  signal,
}: {
  source: RecordingSource;
  range: { from: Date; before: Date };
  signal: AbortSignal;
}): Promise<string[]> => {
  const { ownNumbers, recordings } = await readFromProvider(source, range, signal);

  if (ownNumbers === null || recordings === null) {
    throw signal.reason;
  }

  const { usable, skipReasons } = separateUsable({ ownNumbers, recordings });
  const incoming = usable.filter(({ object }) => object.path.startsWith("call-recordings/incoming/")).length;
  const importedIds = await findImportedCallIds(usable.map(({ object }) => object.callId));
  const recordingsPerCall = countEach(recordings.flatMap(({ callId }) => (callId ? [callId] : [])));
  const aroundOneMinute = recordings.filter(
    ({ durationMs }) => durationMs !== null && durationMs >= 59_000 && durationMs <= 61_000,
  );

  return [
    `Own numbers: ${ownNumbers.length}`,
    `Recordings: ${recordings.length}`,
    `Incoming: ${incoming}`,
    `Outgoing: ${usable.length - incoming}`,
    ...Object.entries(skipLabels).map(
      ([reason, label]) => `Skipped, ${label}: ${skipReasons.filter((other) => other === reason).length}`,
    ),
    ...[...countEach(recordings.map(({ format }) => getFormatName(format)))].map(
      ([format, count]) => `Format ${format}: ${count}`,
    ),
    `Already in Vedika: ${importedIds.size}`,
    `Calls with more than one recording: ${[...recordingsPerCall.values()].filter((count) => count > 1).length}`,
    `Between 59 and 61 seconds long: ${aroundOneMinute.length}`,
    `Audio of the newest can be read: ${await tryAudio(usable, source, signal)}`,
  ];
};
