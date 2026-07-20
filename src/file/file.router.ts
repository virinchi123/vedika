import { createCrudRouter } from "../lib/crud-router.js";
import { createFile, deleteFile, listFiles } from "./file.service.js";
import { parseCreateFileInput, parseFileId, parseListFilesInput } from "./file.validation.js";

export const fileRouter = createCrudRouter({
  list: { responseKey: "files", parseInput: parseListFilesInput, handler: listFiles },
  create: {
    responseKey: "file",
    parseInput: parseCreateFileInput,
    handler: createFile,
  },
  delete: { parseId: parseFileId, handler: deleteFile },
});
