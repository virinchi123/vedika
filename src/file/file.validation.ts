import { parseOptionalString } from "../auth/auth.validation.js";
import { ensureObject, ensureRequiredString } from "../lib/crud-validation.js";
import type { CreateFileInput } from "./file.service.js";
import type { FileListCursor, ListFilesInput } from "./file.service.js";
import { parseCreatedAtCursor, parseCursorPageParams } from "../lib/listing.js";

export const parseCreateFileInput = (value: unknown): CreateFileInput => {
  const payload = ensureObject(value, "body");

  return {
    gcsPath: ensureRequiredString(payload.gcsPath, "gcsPath"),
    extension: ensureRequiredString(payload.extension, "extension"),
    originalName: parseOptionalString(payload.originalName, {
      fieldName: "originalName",
    }),
    eventBookingId: ensureRequiredString(payload.eventBookingId, "eventBookingId"),
  };
};

export const parseFileId = (value: unknown): string => ensureRequiredString(value, "fileId");

export const parseListFilesInput = (value: unknown): ListFilesInput => {
  const query = ensureObject(value, "query");
  return {
    ...parseCursorPageParams(value, { parseCursor: (cursor): FileListCursor => parseCreatedAtCursor(cursor) }),
    eventBookingId: parseOptionalString(query.eventBookingId, { fieldName: "eventBookingId" }),
  };
};
