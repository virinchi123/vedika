// Shows the calls that belong to several events, and makes the index that allows one event per call. Prints ids, and
// each call's direction and time, never names or phone numbers. See docs/production-maintenance-handoff.md.
import type { CustomerInteractionType, Prisma, PrismaClient } from "../generated/prisma/client.js";
import { describeFailure, fail, loadSettings } from "../lib/command-line.js";
import { getDayAndTimeInIndia } from "../lib/day-in-india.js";

type CallWithSeveralEvents = {
  id: string;
  interactionType: CustomerInteractionType;
  occurredAt: Date;
  eventBookingIds: string[];
};

// As the app names them. It never shows a call's id, so staff find a call by its direction and time.
const directionNames: Record<CustomerInteractionType, string> = {
  PHONE_IN: "Phone-in",
  PHONE_OUT: "Phone-out",
  MISSED_CALL: "Missed call",
  WALK_IN: "Walk-in",
};

const findCallsWithSeveralEvents = (db: Prisma.TransactionClient) =>
  db.$queryRaw<CallWithSeveralEvents[]>`
    SELECT "call"."id", "call"."interactionType", "call"."occurredAt",
      array_agg("link"."B" ORDER BY "link"."B" COLLATE "C") AS "eventBookingIds"
    FROM "_CustomerInteractionToEventBooking" AS "link"
    JOIN "CustomerInteraction" AS "call" ON "call"."id" = "link"."A"
    GROUP BY "call"."id" HAVING count(*) > 1
    ORDER BY "call"."id" COLLATE "C"
  `;

const hasIndex = async (db: Prisma.TransactionClient): Promise<boolean> => {
  const [row] = await db.$queryRaw<Array<{ found: boolean }>>`
    SELECT to_regclass('"CustomerInteraction_one_event_key"') IS NOT NULL AS "found"
  `;

  return row?.found === true;
};

const report = async (prisma: PrismaClient): Promise<void> => {
  const calls = await findCallsWithSeveralEvents(prisma);

  console.log(`Calls with several events: ${calls.length}.`);
  calls.forEach(({ id, interactionType, occurredAt, eventBookingIds }) => {
    const call = `Call ${id}, ${directionNames[interactionType]}, ${getDayAndTimeInIndia(occurredAt)}`;
    console.log(`${call}: events ${eventBookingIds.join(", ")}`);
  });

  if (await hasIndex(prisma)) {
    console.log("The index is there.");
  } else {
    console.log(`The index isn't there.${calls.length === 0 ? " Run it again with --confirm to make it." : ""}`);
  }
};

// Guarded like the migration one_event_per_call, which makes the same index.
const makeIndex = async (prisma: PrismaClient): Promise<void> => {
  const callCount = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`LOCK TABLE "_CustomerInteractionToEventBooking" IN SHARE ROW EXCLUSIVE MODE`;
    const { length } = await findCallsWithSeveralEvents(tx);

    if (length === 0) {
      await tx.$executeRaw`
        CREATE UNIQUE INDEX IF NOT EXISTS "CustomerInteraction_one_event_key"
        ON "_CustomerInteractionToEventBooking" ("A")
      `;
    }

    return length;
  });

  if (callCount > 0) {
    fail(`Calls with several events: ${callCount}. The index isn't made.`);
  } else {
    console.log("The index is there.");
  }
};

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

  try {
    await (option === "--confirm" ? makeIndex(prisma) : report(prisma));
  } finally {
    await prisma.$disconnect();
  }
};

await run().catch((error: unknown) => fail(describeFailure(error, "someone else was tagging calls")));
