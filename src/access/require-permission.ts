import type { RequestHandler } from "express";

import { HttpError } from "../auth/http-error.js";
import { isAllowed, type Permission } from "./permissions.js";

// Use after requireAuth. Without a user it denies.
export const requirePermission = (permission: Permission): RequestHandler => (request, _response, next) => {
  if (!isAllowed(request.user?.roles ?? [], permission)) {
    throw new HttpError(403, "You are not authorized to perform this action.");
  }

  next();
};
