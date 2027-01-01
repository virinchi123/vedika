import { asyncHandler } from "../lib/async-handler.js";
import { createCrudRouter } from "../lib/crud-router.js";
import {
  completeFollowup,
  createFollowup,
  deleteFollowup,
  getFollowupById,
  listFollowups,
} from "./followup.service.js";
import {
  parseCompleteFollowupInput,
  parseCreateFollowupInput,
  parseFollowupId,
  parseListFollowupsInput,
} from "./followup.validation.js";

export const followupRouter = createCrudRouter({
  list: {
    responseKey: "followups",
    parseInput: parseListFollowupsInput,
    handler: listFollowups,
  },
  getById: {
    responseKey: "followup",
    parseId: parseFollowupId,
    handler: getFollowupById,
  },
  create: {
    responseKey: "followup",
    parseInput: parseCreateFollowupInput,
    handler: createFollowup,
  },
  delete: {
    parseId: parseFollowupId,
    handler: deleteFollowup,
  },
});

followupRouter.post(
  "/:id/done",
  asyncHandler(async (request, response) => {
    const eventBooking = await completeFollowup(
      parseFollowupId(request.params.id),
      parseCompleteFollowupInput(request.body),
    );

    response.status(200).json({
      eventBooking,
    });
  }),
);
