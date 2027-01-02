// Reports on stored files that nobody uses or, with --confirm, deletes them. Prints counts and record ids, never paths:
// they can contain phone numbers. See docs/unused-files.md.
import { describeFailure, fail, loadSettings } from "../lib/command-line.js";

const run = async (): Promise<void> => {
  const [option, ...rest] = process.argv.slice(2);

  if ((option !== undefined && option !== "--confirm") || rest.length > 0) {
    fail("Use: [--confirm].");
    return;
  }

  if (!(await loadSettings())) {
    return;
  }

  const { prisma } = await import("../lib/prisma.js");
  const { deleteUnusedFiles, findUnusedFiles } = await import("../stored-file/unused-files.js");

  try {
    const unused = await findUnusedFiles();

    console.log(`Removed documents that are still stored: ${unused.removed.length}.`);
    unused.removed.forEach(({ id }) => console.log(`File ${id}`));
    console.log(`Uploads that were never saved: ${unused.unsavedPaths.length}.`);

    if (option === "--confirm") {
      const { failed } = await deleteUnusedFiles(unused);

      console.log(`Deletions that failed: ${failed}.`);

      if (failed > 0) {
        process.exitCode = 1;
      }
    } else if (unused.removed.length + unused.unsavedPaths.length > 0) {
      console.log("Nothing is deleted. Run it again with --confirm to delete these files.");
    }
  } finally {
    await prisma.$disconnect();
  }
};

await run().catch((error: unknown) => fail(describeFailure(error, "someone else was changing files")));
