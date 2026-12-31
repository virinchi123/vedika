import { prisma } from "../src/lib/prisma.js";
import { assertSafeTestDatabase } from "./integration-test-utils.js";

/**
 * For calls from before a call could have one event only: with the index in place, Prisma leaves their second link out
 * without an error. Deletes all links afterwards, because the index can't come back while a call has several.
 */
export const withOldLinks = async (run: () => Promise<void>): Promise<void> => {
  await assertSafeTestDatabase();
  await prisma.$executeRaw`DROP INDEX IF EXISTS "CustomerInteraction_one_event_key"`;

  try {
    await run();
  } finally {
    await prisma.$executeRaw`DELETE FROM "_CustomerInteractionToEventBooking"`;
    await prisma.$executeRaw`
      CREATE UNIQUE INDEX IF NOT EXISTS "CustomerInteraction_one_event_key"
      ON "_CustomerInteractionToEventBooking" ("A")
    `;
  }
};

/** Made without the server's own rule, so it can have several events, be missed and tagged, or ignored and tagged. */
export const createCall = async ({
  interactionType = "PHONE_IN",
  occurredAt = new Date("2027-04-12T10:00:00.000Z"),
  ignoredOn = null,
  eventBookingIds = [],
}: {
  interactionType?: "PHONE_IN" | "PHONE_OUT" | "MISSED_CALL";
  occurredAt?: Date;
  ignoredOn?: Date | null;
  eventBookingIds?: string[];
} = {}): Promise<string> =>
  (
    await prisma.customerInteraction.create({
      data: {
        interactionType,
        occurredAt,
        ignoredOn,
        eventBookings: { connect: eventBookingIds.map((id) => ({ id })) },
      },
    })
  ).id;
