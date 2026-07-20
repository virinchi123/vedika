import { createCrudRouter } from "../lib/crud-router.js";
import { asyncHandler } from "../lib/async-handler.js";
import {
  createFollowup,
  completeFollowup,
  deleteFollowup,
  getFollowupById,
  listFollowups,
} from "./followup.service.js";
import {
  parseCreateFollowupInput,
  parseCompleteFollowupInput,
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
  "/:id/complete",
  asyncHandler(async (request, response) => {
    await completeFollowup(parseFollowupId(request.params.id), parseCompleteFollowupInput(request.body));
    response.status(204).send();
  }),
);
