import type { EventStatusType } from "../generated/prisma/client.js";

export const eventStatusTypeLabels: Record<EventStatusType, string> = {
  PURSUIT: "Pursuit",
  CONFIRMED: "Confirmed",
  CLOSED: "Closed",
  CANCELLED: "Cancelled",
  CLOSED_LOST: "Closed-Lost",
};
