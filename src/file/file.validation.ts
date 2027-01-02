import { ensureObject, parseId, parseOptionalText, parseRequiredText } from "../lib/crud-validation.js";
import { parseEventFilePath } from "../stored-file/stored-file.paths.js";
import type { CreateFileInput } from "./file.service.js";

export const parseCreateFileInput = (value: unknown): CreateFileInput => {
  const payload = ensureObject(value, "body");
  const gcsPath = parseRequiredText(payload.gcsPath, "gcsPath");
  const eventBookingId = parseId(payload.eventBookingId, "eventBookingId");

  return {
    gcsPath: parseEventFilePath(gcsPath, eventBookingId),
    extension: parseRequiredText(payload.extension, "extension"),
    originalName: parseOptionalText(payload.originalName, "originalName"),
    eventBookingId,
  };
};
