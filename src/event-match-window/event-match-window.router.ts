import { asyncHandler } from "../lib/async-handler.js";
import { createCrudRouter } from "../lib/crud-router.js";
import { getEventMatchWindow, saveEventMatchWindow } from "./event-match-window.service.js";
import { parseEventMatchWindowInput } from "./event-match-window.validation.js";

// One value for everyone, so its routes have no id.
export const eventMatchWindowRouter = createCrudRouter({});

eventMatchWindowRouter.get(
  "/",
  asyncHandler(async (_request, response) => {
    response.status(200).json({
      eventMatchWindow: await getEventMatchWindow(),
    });
  }),
);

eventMatchWindowRouter.put(
  "/",
  asyncHandler(async (request, response) => {
    response.status(200).json({
      eventMatchWindow: await saveEventMatchWindow(parseEventMatchWindowInput(request.body)),
    });
  }),
);
