import { extname } from "node:path/posix";

import { HttpError } from "../auth/http-error.js";
import { parsePackageFilePath } from "../service-package/package-files.js";

const maxPathBytes = 1_024;
const areaPattern = /^(?:call-recordings\/(?:incoming|outgoing)|documents|walk-ins)\//;
const recordingPrefix = "call-recordings/";
const packagePrefix = "documents/service-packages/";
const id = "[A-Za-z0-9_-]{1,128}";
const documentFolder = "(?:pdfs|images|files|service-invoices|payment-proofs|voice-notes)";
const eventFilePattern = new RegExp(`^(?:documents/(${id})/${documentFolder}|walk-ins/(${id}))/${id}\\.([a-z0-9]{1,15})$`);
const newDocumentExtensions = ["pdf", "jpg", "jpeg", "png", "webp", "heic", "heif", "doc", "docx", "xls", "xlsx"];
const eventFolderPattern = new RegExp(`^(?:documents|walk-ins)/(${id})/`);
const registrablePattern = /^documents\/(?!service-packages\/)[^/]+\/(?!voice-notes(?:\/|$))/;
const eventBookingIdPattern = new RegExp(`^${id}$`);

export const isEventBookingId = (value: unknown): value is string =>
  typeof value === "string" && eventBookingIdPattern.test(value);

/** Null for a path outside the folders of events. The folder may also be another one, such as that of the packages. */
export const readEventFolder = (gcsPath: string): string | null => eventFolderPattern.exec(gcsPath)?.[1] ?? null;

/** Also for older files, whose names follow no rule. Empty when there is none. */
export const readExtension = (gcsPath: string): string => extname(gcsPath).slice(1).toLowerCase();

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

export const notADocumentOfEventError = () => new HttpError(400, "This file isn't a document of this event.");

/** Older files may lie in other folders of the event than new ones. */
const parsePathInEvent = (value: unknown, eventBookingId: string): { gcsPath: string; folder: string | undefined } => {
  const gcsPath = parseDeletablePath(value);
  const eventFolder = `documents/${eventBookingId}/`;

  if (!gcsPath.startsWith(eventFolder)) {
    throw notADocumentOfEventError();
  }

  return { gcsPath, folder: gcsPath.slice(eventFolder.length).split("/")[0] };
};

/** Whether an event can have this file registered. A voice note is saved with its interaction instead. */
export const isRegistrablePath = (gcsPath: string): boolean => registrablePattern.test(gcsPath);

/** Whether it lies in the folder of the files of all service packages. */
export const isPackagePath = (gcsPath: string): boolean => gcsPath.startsWith(packagePrefix);

/** A file that can be registered for its event. */
export const parseEventFilePath = (value: unknown, eventBookingId: string): string => {
  const { gcsPath } = parsePathInEvent(value, eventBookingId);

  if (!isRegistrablePath(gcsPath)) {
    throw notADocumentOfEventError();
  }

  return gcsPath;
};

/** A document that can be removed from its event. */
export const parseEventDocumentPath = (value: unknown, eventBookingId: string): string => {
  const { gcsPath, folder } = parsePathInEvent(value, eventBookingId);

  if (folder === "service-invoices" || folder === "voice-notes") {
    throw new HttpError(400, "Vendor invoices and voice notes can't be changed here.");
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

/** A document that can be added to its event. */
export const parseNewEventDocumentPath = (
  value: unknown,
  eventBookingId: string,
): { gcsPath: string; extension: string } => {
  const { gcsPath, extension } = parseUploadPath(parseEventDocumentPath(value, eventBookingId));

  if (!newDocumentExtensions.includes(extension)) {
    throw new HttpError(
      400,
      "Documents must be PDF, JPG, JPEG, PNG, WEBP, HEIC, HEIF, DOC, DOCX, XLS or XLSX files.",
    );
  }

  return { gcsPath, extension };
};
