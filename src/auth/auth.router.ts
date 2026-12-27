import { Router } from "express";

import { appConfig } from "../config/app.js";
import { asyncHandler } from "../lib/async-handler.js";
import { requireAuth } from "./auth.middleware.js";
import { loginUser, refreshAuthSession, revokeAuthSession, serializeUser } from "./auth.service.js";
import {
  parseLoginIdentifier,
  parseOptionalString,
  parsePassword,
  parseRefreshToken,
} from "./auth.validation.js";
import { createRateLimitMiddleware, loginFailures } from "./rate-limit.js";

export const authRouter = Router();

const loginRateLimit = createRateLimitMiddleware({
  name: "login",
  windowMs: appConfig.authRateLimitWindowMs,
  maxRequests: appConfig.authRateLimitMaxRequests,
});

const refreshRateLimit = createRateLimitMiddleware({
  name: "refresh",
  windowMs: appConfig.authRateLimitWindowMs,
  maxRequests: appConfig.authRateLimitMaxRequests,
});

export const resetAuthRateLimit = (): void => {
  loginRateLimit.reset();
  refreshRateLimit.reset();
  loginFailures.reset();
};

authRouter.post(
  "/login",
  loginRateLimit,
  asyncHandler(async (request, response) => {
    const result = await loginUser({
      identifier: parseLoginIdentifier(request.body?.phoneNumber, request.body?.emailAddress),
      password: parsePassword(request.body?.password),
      deviceName: parseOptionalString(request.body?.deviceName, {
        fieldName: "deviceName",
        maxLength: 120,
      }),
    });

    response.status(200).json(result);
  }),
);

authRouter.post(
  "/refresh",
  refreshRateLimit,
  asyncHandler(async (request, response) => {
    const result = await refreshAuthSession({
      refreshToken: parseRefreshToken(request.body?.refreshToken),
      deviceName: parseOptionalString(request.body?.deviceName, {
        fieldName: "deviceName",
        maxLength: 120,
      }),
    });

    response.status(200).json(result);
  }),
);

authRouter.post(
  "/logout",
  asyncHandler(async (request, response) => {
    await revokeAuthSession(parseRefreshToken(request.body?.refreshToken));
    response.status(204).send();
  }),
);

authRouter.get(
  "/me",
  requireAuth,
  asyncHandler(async (request, response) => {
    response.status(200).json({
      user: serializeUser(request.user!),
    });
  }),
);
