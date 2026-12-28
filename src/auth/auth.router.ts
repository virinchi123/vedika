import { Router } from "express";

import { appConfig } from "../config/app.js";
import { asyncHandler } from "../lib/async-handler.js";
import { requireAuth } from "./auth.middleware.js";
import {
  changePassword,
  isPhoneWhitelisted,
  loginUser,
  refreshAuthSession,
  revokeAuthSession,
  serializeUser,
} from "./auth.service.js";
import {
  parseCurrentPassword,
  parseDeviceName,
  parseDevicePhoneNumber,
  parseLoginIdentifier,
  parseNewPassword,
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

const phoneWhitelistRateLimit = createRateLimitMiddleware({
  name: "device-phone-whitelist",
  windowMs: appConfig.phoneWhitelistRateLimitWindowMs,
  maxRequests: appConfig.phoneWhitelistRateLimitMaxRequests,
});

export const resetAuthRateLimit = (): void => {
  loginRateLimit.reset();
  refreshRateLimit.reset();
  phoneWhitelistRateLimit.reset();
  loginFailures.reset();
};

authRouter.post(
  "/login",
  loginRateLimit,
  asyncHandler(async (request, response) => {
    const result = await loginUser({
      identifier: parseLoginIdentifier(request.body?.phoneNumber, request.body?.emailAddress),
      password: parsePassword(request.body?.password),
      deviceName: parseDeviceName(request.body?.deviceName),
    });

    response.status(200).json(result);
  }),
);

authRouter.post(
  "/device-phone-whitelist",
  phoneWhitelistRateLimit,
  asyncHandler(async (request, response) => {
    const phoneNumber = parseDevicePhoneNumber(request.body?.phoneNumber);

    response.status(200).json({
      whitelisted: phoneNumber !== null && (await isPhoneWhitelisted(phoneNumber)),
    });
  }),
);

authRouter.post(
  "/refresh",
  refreshRateLimit,
  asyncHandler(async (request, response) => {
    const result = await refreshAuthSession({
      refreshToken: parseRefreshToken(request.body?.refreshToken),
      deviceName: parseDeviceName(request.body?.deviceName),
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

authRouter.post(
  "/change-password",
  requireAuth,
  asyncHandler(async (request, response) => {
    await changePassword(request.user!, {
      currentPassword: parseCurrentPassword(request.body?.currentPassword),
      newPassword: parseNewPassword(request.body?.newPassword),
    });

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
