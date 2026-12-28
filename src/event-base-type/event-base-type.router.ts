import { asyncHandler } from "../lib/async-handler.js";
import { createCrudRouter } from "../lib/crud-router.js";
import { createEventBaseType, listEventBaseTypes, saveEventBaseTypeChanges } from "./event-base-type.service.js";
import { parseCreateEventBaseTypeInput, parseEventBaseTypeChanges } from "./event-base-type.validation.js";

// Without a delete: base types are disabled instead, so event types keep theirs.
export const eventBaseTypeRouter = createCrudRouter({
  create: {
    responseKey: "eventBaseType",
    parseInput: parseCreateEventBaseTypeInput,
    handler: createEventBaseType,
  },
});

eventBaseTypeRouter.get(
  "/",
  asyncHandler(async (_request, response) => {
    response.status(200).json({
      eventBaseTypes: await listEventBaseTypes(),
    });
  }),
);

eventBaseTypeRouter.patch(
  "/",
  asyncHandler(async (request, response) => {
    const eventBaseTypes = await saveEventBaseTypeChanges(parseEventBaseTypeChanges(request.body));

    response.status(200).json({
      eventBaseTypes,
    });
  }),
);
