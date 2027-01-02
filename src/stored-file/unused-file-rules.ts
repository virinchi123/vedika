import { draftState, restoredAtLabelName } from "./stored-file.labels.js";
import { isPackagePath, isRegistrablePath } from "./stored-file.paths.js";
import type { StoredFile } from "./stored-file.storage.js";

const settlingTimeMs = 24 * 60 * 60 * 1000;

/** Never a recording or a voice note. */
export const canHoldRemovedFile = (gcsPath: string): boolean => isRegistrablePath(gcsPath) || isPackagePath(gcsPath);

/**
 * Whether a file without a record was never saved. An event's document needs the draft label for that, because older
 * documents have no record and are listed. Every saved attachment of a service package has a record.
 */
export const isUnsavedUpload = ({ gcsPath, labels }: StoredFile): boolean =>
  isPackagePath(gcsPath) ||
  (isRegistrablePath(gcsPath) && labels.state === draftState && labels.documentKind !== "voice-note");

/** False while the request that saves the file, or brings its document back, may still be on its way. */
export const hasSettled = ({ createdAt, labels }: StoredFile, now: number): boolean =>
  [createdAt, labels[restoredAtLabelName]].every(
    (time) => time === undefined || Date.parse(time) <= now - settlingTimeMs,
  );
