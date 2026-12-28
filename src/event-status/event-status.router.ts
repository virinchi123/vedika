import { asyncHandler } from "../lib/async-handler.js";
import { createCrudRouter } from "../lib/crud-router.js";
import { listEventStatuses, saveEventStatusChanges } from "./event-status.service.js";
import { parseEventStatusChanges, parseListEventStatusesInput } from "./event-status.validation.js";

// Without a delete: statuses are disabled instead, so events keep theirs.
export const eventStatusRouter = createCrudRouter({
  list: {
    responseKey: "eventStatuses",
    parseInput: parseListEventStatusesInput,
    handler: listEventStatuses,
  },
});

eventStatusRouter.patch(
  "/",
  asyncHandler(async (request, response) => {
    const eventStatuses = await saveEventStatusChanges(parseEventStatusChanges(request.body));

    response.status(200).json({
      eventStatuses,
    });
  }),
);
