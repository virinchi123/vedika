import { createHash } from "node:crypto";

export type CallRecordingSkipReasonCode =
  | "missing_object_name"
  | "missing_time_created"
  | "invalid_recorded_at"
  | "invalid_path"
  | "invalid_call_id"
  | "unsupported_extension"
  | "date_mismatch"
  | "call_id_conflict"
  | "orphaned_file"
  | "persistence_failure";

export const getCallRecordingObjectLogId = (path: string | null): string =>
  createHash("sha256")
    .update(path ?? "<missing object name>")
    .digest("hex")
    .slice(0, 16);

export const logSkippedObject = (
  path: string | null,
  reasonCode: CallRecordingSkipReasonCode,
): void => {
  console.warn(
    "[call-records] recording skipped",
    JSON.stringify({
      objectId: getCallRecordingObjectLogId(path),
      reasonCode,
    }),
  );
};
