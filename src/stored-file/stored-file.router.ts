import { Router } from "express";

import { requirePermission } from "../access/require-permission.js";
import { requireAuth } from "../auth/auth.middleware.js";
import { asyncHandler } from "../lib/async-handler.js";
import {
  bindVoiceNote,
  createStoredFileLink,
  createStoredFileUpload,
  deleteStoredFile,
  getStoredFile,
  listStoredFiles,
} from "./stored-file.service.js";
import {
  parseDeleteInput,
  parseReadInput,
  parseStoredFileListInput,
  parseUploadInput,
  parseVoiceNoteBindingInput,
} from "./stored-file.validation.js";

// Not made with createCrudRouter, which asks for write permission on every POST: here a path travels in the body, also
// for reading.
export const storedFileRouter = Router();

const requireRead = requirePermission("business.read");
const requireWrite = requirePermission("business.write");

// First, so refusals have the header too.
storedFileRouter.use((_request, response, next) => {
  response.setHeader("Cache-Control", "no-store");
  next();
});
storedFileRouter.use(requireAuth);

storedFileRouter.get(
  "/",
  requireRead,
  asyncHandler(async (request, response) => {
    response.status(200).json({ files: await listStoredFiles(parseStoredFileListInput(request.query)) });
  }),
);

storedFileRouter.post(
  "/details",
  requireRead,
  asyncHandler(async (request, response) => {
    response.status(200).json({ file: await getStoredFile(parseReadInput(request.body)) });
  }),
);

storedFileRouter.post(
  "/links",
  requireRead,
  asyncHandler(async (request, response) => {
    response.status(200).json({ link: await createStoredFileLink(parseReadInput(request.body)) });
  }),
);

storedFileRouter.post(
  "/uploads",
  requireWrite,
  asyncHandler(async (request, response) => {
    response.status(201).json({ upload: await createStoredFileUpload(parseUploadInput(request.body)) });
  }),
);

storedFileRouter.post(
  "/voice-note-bindings",
  requireWrite,
  asyncHandler(async (request, response) => {
    response.status(200).json({ file: await bindVoiceNote(parseVoiceNoteBindingInput(request.body)) });
  }),
);

storedFileRouter.post(
  "/deletions",
  requireWrite,
  asyncHandler(async (request, response) => {
    await deleteStoredFile(parseDeleteInput(request.body));
    response.status(204).send();
  }),
);
