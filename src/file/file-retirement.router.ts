import { Router } from "express";

import { requireAuth } from "../auth/auth.middleware.js";
import { asyncHandler } from "../lib/async-handler.js";
import {
  parseFileRetirementId,
  parseListFileRetirementsInput,
} from "./file-retirement.validation.js";
import {
  completeFileRetirement,
  listFileRetirements,
} from "./file.service.js";

export const fileRetirementRouter = Router();
fileRetirementRouter.use(requireAuth);

fileRetirementRouter.get(
  "/",
  asyncHandler(async (request, response) => {
    const result = await listFileRetirements(
      parseListFileRetirementsInput(request.query),
    );
    response.status(200).json({
      fileRetirements: result.items,
      pageInfo: result.pageInfo,
    });
  }),
);

fileRetirementRouter.post(
  "/:id/complete",
  asyncHandler(async (request, response) => {
    const retirement = await completeFileRetirement(
      parseFileRetirementId(request.params.id),
    );
    response.status(200).json({ fileRetirement: retirement });
  }),
);
