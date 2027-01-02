import { HttpError } from "../auth/http-error.js";
import { getFileBucketName } from "../config/storage.js";
import { ensureObject } from "../lib/crud-validation.js";
import { getDurationMsLabel, getRecordedAtLabel, type CallRecordingObject } from "./call-record-storage.js";

const acceptedEventType = "google.cloud.storage.object.v1.finalized";
const callRecordingPathPrefix = /^call-recordings\/(incoming|outgoing)\//;

const ensureEventString = (value: unknown, fieldName: string): string => {
  if (typeof value !== "string" || value.length === 0) {
    throw new HttpError(400, `${fieldName} must be a non-empty string.`);
  }

  return value;
};

/**
 * Returns null for other objects in the same bucket, which must be acknowledged
 * but are outside this importer's ownership.
 */
export const parseStorageFinalizedEvent = (
  eventType: string | undefined,
  value: unknown,
): CallRecordingObject | null => {
  if (eventType !== acceptedEventType) {
    throw new HttpError(400, "Unsupported CloudEvent type.");
  }

  const payload = ensureObject(value, "body");
  const bucket = ensureEventString(payload.bucket, "bucket");
  const path = ensureEventString(payload.name, "name");

  if (bucket !== getFileBucketName() || !callRecordingPathPrefix.test(path)) {
    return null;
  }

  const rawTimeCreated = ensureEventString(payload.timeCreated, "timeCreated");
  const timeCreated = new Date(rawTimeCreated);

  if (Number.isNaN(timeCreated.getTime())) {
    throw new HttpError(400, "timeCreated must be a valid timestamp.");
  }

  return {
    path,
    timeCreated,
    recordedAt: getRecordedAtLabel(payload.metadata),
    durationMs: getDurationMsLabel(payload.metadata),
  };
};
