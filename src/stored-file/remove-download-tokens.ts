import type { StoredFileStorage } from "./stored-file.storage.js";

/** Goes through every file in the bucket, also those the server doesn't serve. Without `apply` it only counts. */
export const removeDownloadTokens = async (
  storage: StoredFileStorage,
  { apply }: { apply: boolean },
): Promise<{ checked: number; withToken: number; removed: number; failed: number }> => {
  const files = await storage.list("");
  const filesWithToken = files.filter((file) => file.hasDownloadToken);
  let removed = 0;
  let failed = 0;

  for (const { gcsPath } of apply ? filesWithToken : []) {
    try {
      await storage.removeDownloadToken(gcsPath);
      removed += 1;
    } catch {
      failed += 1;
    }
  }

  return { checked: files.length, withToken: filesWithToken.length, removed, failed };
};
