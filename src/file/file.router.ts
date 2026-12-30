import { asyncHandler } from "../lib/async-handler.js";
import { createCrudRouter } from "../lib/crud-router.js";
import { createFile } from "./file.service.js";
import { parseCreateFileInput } from "./file.validation.js";

export const fileRouter = createCrudRouter({});

// Added here because a repeated request answers 200.
fileRouter.post(
  "/",
  asyncHandler(async (request, response) => {
    const { file, isNew } = await createFile(parseCreateFileInput(request.body));

    response.status(isNew ? 201 : 200).json({ file });
  }),
);
