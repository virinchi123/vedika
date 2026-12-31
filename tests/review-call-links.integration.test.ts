import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";

import { databaseConfig } from "../src/config/database.js";
import { prisma } from "../src/lib/prisma.js";
import { createEventBooking } from "./event-test-utils.js";
import { setupIntegrationTestLifecycle } from "./integration-test-utils.js";
import { createCall, withOldLinks } from "./old-call-links.js";

setupIntegrationTestLifecycle();

// Runs as in production, against this test's own database. Without --no-deprecation, stderr would also have a warning
// about how Prisma's adapter reads relations in a transaction.
const runCommand = (args: string[] = [], environment: Record<string, string> = {}) => {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ["--no-deprecation", "--import", "tsx", "src/commands/review-call-links.ts", ...args],
    {
      cwd: new URL("..", import.meta.url),
      encoding: "utf8",
      timeout: 20_000,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "production",
        DATABASE_URL: databaseConfig.connectionUrl,
        JWT_SECRET: "unused-jwt-secret",
        ...environment,
      },
    },
  );

  return { status, stdout, stderr };
};

const hasIndex = async (): Promise<boolean> => {
  const [row] = await prisma.$queryRaw<Array<{ found: boolean }>>`
    SELECT to_regclass('"CustomerInteraction_one_event_key"') IS NOT NULL AS "found"
  `;

  return row!.found;
};

describe("the review-call-links command", () => {
  it("shows the calls with several events, with what the app shows of them, and changes nothing", () =>
    withOldLinks(async () => {
      const events = [await createEventBooking("PURSUIT"), await createEventBooking("PURSUIT")].sort();
      const phoneIn = await createCall({ eventBookingIds: events });
      // Already the next day in India.
      const phoneOut = await createCall({
        interactionType: "PHONE_OUT",
        occurredAt: new Date("2027-04-12T19:05:00.000Z"),
        eventBookingIds: events,
      });
      const missedCall = await createCall({
        interactionType: "MISSED_CALL",
        occurredAt: new Date("2027-04-12T18:29:59.000Z"),
        eventBookingIds: events,
      });
      await createCall({ eventBookingIds: [events[0]!] });
      await createCall();

      assert.deepEqual(runCommand(), {
        status: 0,
        stdout: [
          "Calls with several events: 3.",
          ...[
            `Call ${phoneIn}, Phone-in, 2027-04-12 15:30: events ${events.join(", ")}`,
            `Call ${phoneOut}, Phone-out, 2027-04-13 00:35: events ${events.join(", ")}`,
            `Call ${missedCall}, Missed call, 2027-04-12 23:59: events ${events.join(", ")}`,
          ].sort(),
          "The index isn't there.",
          "",
        ].join("\n"),
        stderr: "",
      });
      assert.equal(await hasIndex(), false);
    }));

  it("says that the index is there", () => {
    assert.deepEqual(runCommand(), {
      status: 0,
      stdout: "Calls with several events: 0.\nThe index is there.\n",
      stderr: "",
    });
  });

  it("doesn't make the index without --confirm, and can be confirmed twice", () =>
    withOldLinks(async () => {
      await createCall({ eventBookingIds: [await createEventBooking("PURSUIT")] });

      assert.deepEqual(runCommand(), {
        status: 0,
        stdout: "Calls with several events: 0.\nThe index isn't there. Run it again with --confirm to make it.\n",
        stderr: "",
      });
      assert.equal(await hasIndex(), false);

      for (let attempt = 0; attempt < 2; attempt += 1) {
        assert.deepEqual(runCommand(["--confirm"]), { status: 0, stdout: "The index is there.\n", stderr: "" });
        assert.equal(await hasIndex(), true);
      }
    }));

  it("stops with --confirm while a call has several events, and keeps them", () =>
    withOldLinks(async () => {
      const call = await createCall({
        eventBookingIds: [await createEventBooking("PURSUIT"), await createEventBooking("PURSUIT")],
      });

      assert.deepEqual(runCommand(["--confirm"]), {
        status: 1,
        stdout: "",
        stderr: "Calls with several events: 1. The index isn't made.\n",
      });
      assert.equal(await hasIndex(), false);
      assert.equal(await prisma.eventBooking.count({ where: { customerInteractions: { some: { id: call } } } }), 2);
    }));

  it("exits 1 and explains arguments and settings it can't use", () => {
    for (const args of [["report"], ["--confirm", "--confirm"]]) {
      assert.deepEqual(runCommand(args), { status: 1, stdout: "", stderr: "Use: [--confirm].\n" });
    }

    const { status, stdout, stderr } = runCommand([], { DATABASE_URL: "" });

    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /^Check DATABASE_URL and the other settings: /);
  });
});
