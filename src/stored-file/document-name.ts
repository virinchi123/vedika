import { basename } from "node:path/posix";

import { readExtension } from "./stored-file.paths.js";

/** The labels of a stored file, with the name that its record has. That name is newer than the one of the upload. */
export const withRecordedName = (
  labels: Record<string, string>,
  recordedName: string | null | undefined,
): Record<string, string> => (recordedName ? { ...labels, originalName: recordedName } : labels);

/** The name that people see. Without one, it is that of the stored file. */
export const readDocumentName = (
  { gcsPath, labels }: { gcsPath: string; labels: Record<string, string> },
  recordedName: string | null,
): string => withRecordedName(labels, recordedName).originalName?.trim() || basename(gcsPath);

export const hasSameExtension = (firstName: string, secondName: string): boolean =>
  readExtension(firstName) === readExtension(secondName);
