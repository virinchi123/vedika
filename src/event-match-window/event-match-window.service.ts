import type { EventMatchWindow, Prisma } from "../generated/prisma/client.js";
import type { EventMatchSettingGetPayload, EventMatchSettingSelect } from "../generated/prisma/models/EventMatchSetting.js";
import { prisma } from "../lib/prisma.js";

const eventMatchWindowSelect = { window: true, updatedAt: true } satisfies EventMatchSettingSelect;

export type EventMatchWindowResponse = EventMatchSettingGetPayload<{ select: typeof eventMatchWindowSelect }>;

// The migration adds the only row that there is.
const theSetting = { id: 1 };

export const getEventMatchWindow = (
  client: Prisma.TransactionClient = prisma,
): Promise<EventMatchWindowResponse> =>
  client.eventMatchSetting.findUniqueOrThrow({ where: theSetting, select: eventMatchWindowSelect });

export const readMatchWindow = async (transactionClient?: Prisma.TransactionClient): Promise<EventMatchWindow> =>
  (await getEventMatchWindow(transactionClient)).window;

export const saveEventMatchWindow = (window: EventMatchWindow): Promise<EventMatchWindowResponse> =>
  prisma.eventMatchSetting.update({ where: theSetting, data: { window }, select: eventMatchWindowSelect });
