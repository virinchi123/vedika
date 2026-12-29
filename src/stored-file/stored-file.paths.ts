import { HttpError } from "../auth/http-error.js";
import { parsePackageFilePath } from "../service-package/package-files.js";

const maxPathBytes = 1_024;
const areaPattern = /^(?:call-recordings\/(?:incoming|outgoing)|documents|walk-ins)\//;
const recordingPrefix = "call-recordings/";
const id = "[A-Za-z0-9_-]{1,128}";
const documentFolder = "(?:pdfs|images|files|service-invoices|payment-proofs|voice-notes)";
const eventFilePattern = new RegExp(`^(?:documents/(${id})/${documentFolder}|walk-ins/(${id}))/${id}\\.([a-z0-9]{1,15})$`);
const eventBookingIdPattern = new RegExp(`^${id}$`);

export const isEventBookingId = (value: unknown): value is string =>
  typeof value === "string" && eventBookingIdPattern.test(value);

export const parseReadablePath = (value: unknown): string => {
  if (
    typeof value !== "string" ||
    Buffer.byteLength(value) > maxPathBytes ||
    // Control characters, and halves of a character, which can't be part of a web address.
    /[\p{Cc}\p{Cs}]/u.test(value) ||
    value.split("/").some((part) => ["", ".", ".."].includes(part)) ||
    !areaPattern.test(value)
  ) {
    throw new HttpError(400, "gcsPath is invalid.");
  }

  return value;
};

export const parseDeletablePath = (value: unknown): string => {
  const gcsPath = parseReadablePath(value);

  if (gcsPath.startsWith(recordingPrefix)) {
    throw new HttpError(400, "This file can't be changed.");
  }

  return gcsPath;
};

/** `eventBookingId` is null for the files of service packages. */
export const parseUploadPath = (
  value: unknown,
): { gcsPath: string; extension: string; eventBookingId: string | null; isPackageFile: boolean } => {
  // Whatever can't be deleted can't be uploaded either.
  const gcsPath = parseDeletablePath(value);
  const [, documentEventId, walkInEventId, extension] = eventFilePattern.exec(gcsPath) ?? [];

  if (extension === undefined) {
    return { ...parsePackageFilePath(gcsPath), eventBookingId: null, isPackageFile: true };
  }

  return { gcsPath, extension, eventBookingId: documentEventId ?? walkInEventId!, isPackageFile: false };
};
