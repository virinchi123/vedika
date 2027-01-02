// Removes the download tokens of stored files, or only counts them. Prints numbers, never paths: they contain phone
// numbers. See docs/production-maintenance-handoff.md.
import { fail } from "../lib/command-line.js";
import { getErrorCode } from "../lib/error-code.js";
import { removeDownloadTokens } from "../stored-file/remove-download-tokens.js";
import { GoogleStoredFileStorage } from "../stored-file/stored-file.storage.js";

const run = async (): Promise<void> => {
  const [option, ...rest] = process.argv.slice(2);

  if ((option !== undefined && option !== "--confirm") || rest.length > 0) {
    fail("Use: no argument to count, or --confirm to remove.");
    return;
  }

  const { checked, withToken, removed, failed } = await removeDownloadTokens(new GoogleStoredFileStorage(), {
    apply: option === "--confirm",
  });

  console.log(`Checked: ${checked}. With token: ${withToken}. Removed: ${removed}. Failed: ${failed}.`);

  if (failed > 0) {
    process.exitCode = 1;
  }
};

await run().catch((error: unknown) =>
  fail(`File storage could not be reached. Error code: ${getErrorCode(error)}.`),
);
