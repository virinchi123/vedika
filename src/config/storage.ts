import { HttpError } from "../auth/http-error.js";

const defaultNames: Partial<Record<string, string>> = {
  production: "vedika-494214.firebasestorage.app",
  test: "vedika-test-files",
};

/**
 * The bucket with the stored files. Read when the storage is used, so the server starts without it. It isn't in env.ts,
 * which needs the settings of the database: remove-download-tokens runs without them.
 */
export const getFileBucketName = (): string => {
  const name = process.env.FILE_BUCKET_NAME?.trim() || defaultNames[process.env.NODE_ENV ?? ""];

  if (name === undefined) {
    // Logs and commands show only the code of an error, so the code names the setting too.
    throw new HttpError(
      503,
      "FILE_BUCKET_NAME must be set to use the file storage.",
      "ERR_FILE_BUCKET_NAME_NOT_SET",
    );
  }

  return name;
};
