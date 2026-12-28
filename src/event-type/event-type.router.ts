import { asyncHandler } from "../lib/async-handler.js";
import { createCrudRouter } from "../lib/crud-router.js";
import { createEventType, listEventTypes, saveEventTypeChanges, updateEventType } from "./event-type.service.js";
import { parseEventTypeChanges, parseEventTypeId, parseEventTypeInput } from "./event-type.validation.js";

// Without a delete: event types are disabled instead, so events keep theirs.
export const eventTypeRouter = createCrudRouter({
  create: {
    responseKey: "eventType",
    parseInput: parseEventTypeInput,
    handler: createEventType,
  },
  update: {
    responseKey: "eventType",
    parseId: parseEventTypeId,
    parseInput: parseEventTypeInput,
    handler: updateEventType,
  },
});

eventTypeRouter.get(
  "/",
  asyncHandler(async (_request, response) => {
    response.status(200).json({
      eventTypes: await listEventTypes(),
    });
  }),
);

eventTypeRouter.patch(
  "/",
  asyncHandler(async (request, response) => {
    const eventTypes = await saveEventTypeChanges(parseEventTypeChanges(request.body));

    response.status(200).json({
      eventTypes,
    });
  }),
);
