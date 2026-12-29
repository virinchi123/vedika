import { HttpError } from "../auth/http-error.js";
import { ensureObject } from "../lib/crud-validation.js";
import { isEventBookingId, parseReadablePath } from "./stored-file.paths.js";

export type StoredFileListInput = {
  eventBookingId: string;
  kind: "documents" | "voice-notes";
};

export const parseStoredFileListInput = (value: unknown): StoredFileListInput => {
  const { eventBookingId, kind } = ensureObject(value, "query");

  if (!isEventBookingId(eventBookingId)) {
    throw new HttpError(400, "eventBookingId is invalid.");
  }

  if (kind !== "documents" && kind !== "voice-notes") {
    throw new HttpError(400, "kind must be documents or voice-notes.");
  }

  return { eventBookingId, kind };
};

export const parseReadInput = (value: unknown): string => parseReadablePath(ensureObject(value, "body").gcsPath);
