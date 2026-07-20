import { createHash, createHmac, randomBytes } from "node:crypto";

import { SignJWT, jwtVerify } from "jose";

import { appConfig } from "../config/app.js";
import { HttpError } from "./http-error.js";

const secretKey = new TextEncoder().encode(appConfig.jwtSecret);

type AccessTokenPayload = {
  sid: string;
  type: "access";
};

export const generateRefreshToken = (): string => randomBytes(32).toString("base64url");

export const hashRefreshToken = (refreshToken: string): string => {
  return createHash("sha256").update(refreshToken).digest("hex");
};

/**
 * Produces the next opaque refresh token without storing token plaintext.
 * Domain separation and a structured payload keep this independent from JWT
 * signing even though both operations use the deployment's stable auth secret.
 */
export const deriveRotatedRefreshToken = ({
  sessionId,
  nextSessionGeneration,
  refreshRequestId,
  previousRefreshToken,
  deviceName,
}: {
  sessionId: string;
  nextSessionGeneration: number;
  refreshRequestId: string;
  previousRefreshToken: string;
  deviceName: string | null;
}): string => {
  const payload = JSON.stringify({
    version: 1,
    sessionId,
    nextSessionGeneration,
    refreshRequestId,
    previousRefreshToken,
    deviceName,
  });

  return createHmac("sha256", secretKey)
    .update("vedika-refresh-token-rotation-v1\0")
    .update(payload)
    .digest("base64url");
};

export const signAccessToken = async ({
  userId,
  sessionId,
  issuedAtMs,
  expiresAtMs,
}: {
  userId: string;
  sessionId: string;
  issuedAtMs: number;
  expiresAtMs: number;
}): Promise<string> => {
  return new SignJWT({
    sid: sessionId,
    type: "access",
  } satisfies AccessTokenPayload)
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuedAt(Math.floor(issuedAtMs / 1000))
    .setExpirationTime(Math.floor(expiresAtMs / 1000))
    .sign(secretKey);
};

export const verifyAccessToken = async (
  token: string,
): Promise<{
  userId: string;
  sessionId: string;
}> => {
  const { payload } = await jwtVerify(token, secretKey);
  const userId = payload.sub;
  const sessionId = payload.sid;

  if (typeof userId !== "string" || typeof sessionId !== "string" || payload.type !== "access") {
    throw new HttpError(401, "Invalid or expired access token.");
  }

  return {
    userId,
    sessionId,
  };
};
