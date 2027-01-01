import { ensureObject, parseId, parseOptionalText, parseRequiredText } from "../lib/crud-validation.js";
import type { CreateFileInput } from "./file.service.js";

export const parseCreateFileInput = (value: unknown): CreateFileInput => {
  const payload = ensureObject(value, "body");

  return {
    gcsPath: parseRequiredText(payload.gcsPath, "gcsPath"),
    extension: parseRequiredText(payload.extension, "extension"),
    originalName: parseOptionalText(payload.originalName, "originalName"),
    eventBookingId: parseId(payload.eventBookingId, "eventBookingId"),
  };
};
