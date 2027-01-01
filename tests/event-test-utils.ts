import assert from "node:assert/strict";

import type { Response } from "supertest";

import type { EventStatusType, Prisma } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";

export const assertAnswer = ({ status, body, text }: Response, expectedStatus: number, expectedBody?: object): void => {
  assert.equal(status, expectedStatus, text);

  if (expectedBody !== undefined) {
    assert.deepEqual(body, expectedBody);
  }
};

/** The day in India, this many days after a time. */
export const dayAfter = (time: Date | number, days: number): string =>
  new Date(Number(time) + (5.5 + days * 24) * 60 * 60 * 1000).toISOString().slice(0, 10);

export const createStatus = async (
  type: EventStatusType,
  { name = `${type} ${crypto.randomUUID()}`, enabled = true } = {},
): Promise<string> => (await prisma.eventStatus.create({ data: { name, type, enabled } })).id;

export const createType = async (enabled = true): Promise<string> =>
  (await prisma.eventType.create({ data: { name: `Type ${crypto.randomUUID()}`, enabled } })).id;

/** An event with a new status of this type. The vendors get their services too. */
export const createEventBooking = async (
  statusType: EventStatusType,
  { vendorIds = [], ...details }: Partial<Prisma.EventBookingUncheckedCreateInput> & { vendorIds?: string[] } = {},
): Promise<string> =>
  (
    await prisma.eventBooking.create({
      data: {
        mode: "PHONE_IN",
        eventStatusId: await createStatus(statusType),
        eventTypeId: await createType(),
        bookingStart: new Date("2027-04-20T10:00:00.000Z"),
        bookingEnd: new Date("2027-04-20T12:00:00.000Z"),
        customerName: "Priya Sharma",
        phoneNumber1: "9876543210",
        serviceProviders: { connect: vendorIds.map((id) => ({ id })) },
        services: { create: vendorIds.map((serviceProviderId) => ({ serviceProviderId })) },
        ...details,
      },
    })
  ).id;

export const createFollowup = async (
  eventBookingId: string,
  day: string,
  details: Pick<Prisma.FollowupUncheckedCreateInput, "number" | "completedAt" | "createdAt"> = {},
): Promise<string> =>
  (await prisma.followup.create({ data: { type: "BOOKING", eventBookingId, dueDate: new Date(day), ...details } })).id;

/** Each follow-up as "number day", and "done" when it is. */
export const readFollowups = async (eventBookingId: string): Promise<string[]> =>
  (await prisma.followup.findMany({ where: { eventBookingId }, orderBy: [{ dueDate: "asc" }, { id: "asc" }] })).map(
    ({ number, dueDate, completedAt }) =>
      `${number} ${dueDate.toISOString().replace("T00:00:00.000Z", "")}${completedAt === null ? "" : " done"}`,
  );
