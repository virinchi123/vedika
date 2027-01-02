import type { Request } from "express";

import { isAllowed } from "../access/permissions.js";
import { asyncHandler } from "../lib/async-handler.js";
import { createCrudRouter } from "../lib/crud-router.js";
import { createEventType, listEventTypes, saveEventTypeChanges, updateEventType } from "./event-type.service.js";
import {
  parseCreateEventTypeInput,
  parseEventTypeChanges,
  parseEventTypeId,
  parseUpdateEventTypeInput,
} from "./event-type.validation.js";

// Without a delete: event types are disabled instead, so events keep theirs.
export const eventTypeRouter = createCrudRouter({});

const getSaveOptions = (request: Request) => ({
  mayChooseColor: isAllowed(request.user?.roles ?? [], "eventType.chooseColor"),
});

eventTypeRouter.get(
  "/",
  asyncHandler(async (_request, response) => {
    response.status(200).json({
      eventTypes: await listEventTypes(),
    });
  }),
);

// This one and the PUT are added here because the colour needs a permission of its own.
eventTypeRouter.post(
  "/",
  asyncHandler(async (request, response) => {
    const eventType = await createEventType(parseCreateEventTypeInput(request.body), getSaveOptions(request));

    response.status(201).json({
      eventType,
    });
  }),
);

eventTypeRouter.put(
  "/:id",
  asyncHandler(async (request, response) => {
    const eventType = await updateEventType(
      parseEventTypeId(request.params.id),
      parseUpdateEventTypeInput(request.body),
      getSaveOptions(request),
    );

    response.status(200).json({
      eventType,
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
