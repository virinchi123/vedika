import { HttpError } from "../auth/http-error.js";
import { EventTypeColor } from "../generated/prisma/enums.js";

export const eventTypeColors = Object.values(EventTypeColor);

/** The least used colour, and of those the first. */
export const nextColor = (used: EventTypeColor[]): EventTypeColor => {
  const countUses = (color: EventTypeColor) => used.filter((usedColor) => usedColor === color).length;

  return eventTypeColors.reduce((best, color) => (countUses(color) < countUses(best) ? color : best));
};

type ColoredType = { id: string; createdAt: Date; color: EventTypeColor | null };

const compareAge = (left: ColoredType, right: ColoredType): number =>
  left.createdAt.getTime() - right.createdAt.getTime() || (left.id < right.id ? -1 : 1);

/** Stored colours stay. The others get the next colour in turn, oldest first. Keeps the order of `types`. */
export const fillColors = <T extends ColoredType>(types: T[]): (Omit<T, "color"> & { color: EventTypeColor })[] => {
  const used = types.flatMap(({ color }) => color ?? []);
  const filled = new Map<string, EventTypeColor>();

  for (const { id } of types.filter(({ color }) => color === null).sort(compareAge)) {
    const color = nextColor(used);
    used.push(color);
    filled.set(id, color);
  }

  return types.map((type) => ({ ...type, color: type.color ?? filled.get(type.id)! }));
};

// Sending the stored colour back isn't a change. An added type has none yet, so any colour for it is a choice.
export const assertColorAllowed = (
  stored: EventTypeColor | null,
  next: EventTypeColor | undefined,
  mayChooseColor: boolean,
): void => {
  if (next !== undefined && next !== stored && !mayChooseColor) {
    throw new HttpError(403, "Only an Admin can choose the colour of an event type.");
  }
};
