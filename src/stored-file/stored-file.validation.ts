import { HttpError } from "../auth/http-error.js";
import { ensureBoolean, ensureObject, parseId } from "../lib/crud-validation.js";
import { parsePackageFileSize, parseSizeInBytes } from "../service-package/package-files.js";
import { draftState, packLabels } from "./stored-file.labels.js";
import { isEventBookingId, parseDeletablePath, parseReadablePath, parseUploadPath } from "./stored-file.paths.js";
import type { VoiceNoteBinding } from "./voice-note-binding.js";

export type StoredFileListInput = {
  eventBookingId: string;
  kind: "documents" | "voice-notes";
};

export type StoredFileUploadInput = {
  gcsPath: string;
  extension: string;
  sizeInBytes: number;
  labels: Record<string, string>;
};

export type StoredFileDeletionInput = { gcsPath: string; onlyIfUnsaved: boolean };

export type VoiceNoteBindingInput = VoiceNoteBinding & { gcsPath: string };

const maxSizeInBytes = 100 * 1024 * 1024;
const maxLabelLength = 500;
const maxPackedLabelBytes = 6_000;
const uploadLabelNames = [
  "eventBookingId",
  "originalName",
  "documentKind",
  "serviceId",
  "serviceProviderId",
  "interactionType",
  "operationId",
  "ownerUserId",
  "source",
  "state",
];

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

export const parseDeleteInput = (value: unknown): StoredFileDeletionInput => {
  const { gcsPath, onlyIfUnsaved } = ensureObject(value, "body");

  return {
    gcsPath: parseDeletablePath(gcsPath),
    onlyIfUnsaved: onlyIfUnsaved === undefined ? false : ensureBoolean(onlyIfUnsaved, "onlyIfUnsaved"),
  };
};

const parseFileSize = (value: unknown): number => {
  const sizeInBytes = parseSizeInBytes(value);

  if (sizeInBytes === 0) {
    throw new HttpError(400, "The file is empty.");
  }

  if (sizeInBytes > maxSizeInBytes) {
    throw new HttpError(400, "The file is too large.");
  }

  return sizeInBytes;
};

// Unchanged: after a lost answer the app compares the stored labels with those it sent.
const parseLabel = (value: unknown, name: string): string => {
  if (typeof value !== "string") {
    throw new HttpError(400, `${name} must be a string.`);
  }

  if (value.length > maxLabelLength) {
    throw new HttpError(400, `${name} must be ${maxLabelLength} characters or fewer.`);
  }

  return value;
};

const parseUploadLabels = (value: unknown, eventBookingId: string | null): Record<string, string> => {
  const entries = Object.entries(ensureObject(value, "labels"));

  if (entries.some(([name]) => !uploadLabelNames.includes(name))) {
    throw new HttpError(400, "labels has an unknown name.");
  }

  const labels: Record<string, string> = Object.fromEntries(
    entries.map(([name, label]) => [name, parseLabel(label, name)]),
  );

  if ((labels.eventBookingId ?? null) !== eventBookingId) {
    throw new HttpError(400, "eventBookingId must be the event in gcsPath.");
  }

  if (labels.state !== undefined && labels.state !== draftState) {
    throw new HttpError(400, `state must be ${draftState}.`);
  }

  if (packLabels(labels).length > maxPackedLabelBytes) {
    throw new HttpError(400, "labels are too long.");
  }

  return labels;
};

export const parseUploadInput = (value: unknown): StoredFileUploadInput => {
  const body = ensureObject(value, "body");
  const { gcsPath, extension, eventBookingId, isPackageFile } = parseUploadPath(body.gcsPath);

  return {
    gcsPath,
    extension,
    sizeInBytes: isPackageFile ? parsePackageFileSize(body.sizeInBytes) : parseFileSize(body.sizeInBytes),
    labels: parseUploadLabels(body.labels, eventBookingId),
  };
};

export const parseVoiceNoteBindingInput = (value: unknown): VoiceNoteBindingInput => {
  const body = ensureObject(value, "body");
  const parseBindingId = (name: keyof VoiceNoteBinding): string => parseId(parseLabel(body[name], name), name);

  return {
    gcsPath: parseDeletablePath(body.gcsPath),
    eventBookingId: parseBindingId("eventBookingId"),
    operationId: parseBindingId("operationId"),
    interactionId: parseBindingId("interactionId"),
    voiceNoteId: parseBindingId("voiceNoteId"),
  };
};
