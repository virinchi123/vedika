import type { EventStatusType } from "../generated/prisma/client.js";

export const newEventStatusType: EventStatusType = "PURSUIT";

// The only copy of these rules: the app gets them as each status's nextTypes.
export const nextStatusTypes: Record<EventStatusType, readonly EventStatusType[]> = {
  PURSUIT: ["CONFIRMED", "CLOSED_LOST"],
  CONFIRMED: ["CANCELLED", "CLOSED"],
  CLOSED: [],
  CANCELLED: ["CONFIRMED"],
  CLOSED_LOST: ["PURSUIT"],
};
