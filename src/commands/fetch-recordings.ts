// Reports on Plivo's recordings of a range of days or, with --confirm, brings them into Vedika. Prints counts, never
// numbers, ids or links. See docs/recording-fetch.md.
import { describeFailure, fail, loadSettings } from "../lib/command-line.js";
import { parseDayInIndia } from "../lib/day-in-india.js";

type Input = { range: { from: Date; before: Date }; isConfirmed: boolean };

const dayInMs = 24 * 60 * 60_000;

const readArguments = (values: string[]): Input | null => {
  const [, from, to, option] = /^--from (\S+)(?: --to (\S+))?( --confirm)?$/.exec(values.join(" ")) ?? [];

  if (from === undefined) {
    fail("Use: --from YYYY-MM-DD [--to YYYY-MM-DD] [--confirm].");
    return null;
  }

  try {
    const now = Date.now();
    const start = parseDayInIndia("--from", from);
    const end = to === undefined ? now : Math.min(parseDayInIndia("--to", to).getTime() + dayInMs, now);

    if (start.getTime() >= end) {
      fail("--from must not be after --to, and not after today.");
      return null;
    }

    return { range: { from: start, before: new Date(end) }, isConfirmed: option !== undefined };
  } catch (error) {
    fail(error instanceof Error ? error.message : "The days can't be read.");
    return null;
  }
};

const run = async (): Promise<void> => {
  const input = readArguments(process.argv.slice(2));

  if (input === null || !(await loadSettings())) {
    return;
  }

  const { appConfig } = await import("../config/app.js");

  if (appConfig.plivo === null) {
    fail("PLIVO_AUTH_ID, PLIVO_AUTH_TOKEN and PLIVO_FETCH_FROM must be set.");
    return;
  }

  const { prisma } = await import("../lib/prisma.js");
  const { PlivoRecordingSource } = await import("../recording-fetch/plivo-source.js");
  const source = new PlivoRecordingSource(appConfig.plivo);
  const { signal } = new AbortController();

  try {
    if (input.isConfirmed) {
      const { fetchRecordings } = await import("../recording-fetch/fetch-recordings.js");
      const { GoogleRecordingStore } = await import("../recording-fetch/recording-store.js");
      // The run logs its counts itself.
      const { failed } = await fetchRecordings({
        source,
        store: new GoogleRecordingStore(),
        range: input.range,
        signal,
      });

      if (failed > 0) {
        process.exitCode = 1;
      }
    } else {
      const { reviewRecordings } = await import("../recording-fetch/review-recordings.js");
      console.log((await reviewRecordings({ source, range: input.range, signal })).join("\n"));
    }
  } finally {
    await prisma.$disconnect();
  }
};

await run().catch((error: unknown) => fail(describeFailure(error, "it was busy")));

// An upload that was stopped would keep the process open for minutes. Exiting drops output that isn't written yet.
await Promise.all(
  [process.stdout, process.stderr].map((stream) => new Promise((resolve) => stream.write("", resolve))),
);
process.exit();
