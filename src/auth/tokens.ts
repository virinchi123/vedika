import { createHash, createHmac, randomBytes } from "node:crypto";

import { SignJWT, errors, jwtVerify, type JWTPayload } from "jose";

import { appConfig } from "../config/app.js";
import { HttpError } from "./http-error.js";

const signingAlgorithm = "HS256";
const secretKey = new TextEncoder().encode(appConfig.jwtSecret);

type AccessTokenPayload = {
  sid: string;
  type: "access";
};

export const generateRefreshToken = (): string => randomBytes(32).toString("base64url");

// Always the same for one token, so a repeated refresh gives the token of the first one again. The purpose
// at the start keeps this use of the secret apart from signing access tokens.
export const deriveNextRefreshToken = (refreshToken: string): string => {
  return createHmac("sha256", secretKey).update(`next refresh token:${refreshToken}`).digest("base64url");
};

export const hashRefreshToken = (refreshToken: string): string => {
  return createHash("sha256").update(refreshToken).digest("hex");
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
    .setProtectedHeader({ alg: signingAlgorithm })
    .setSubject(userId)
    .setIssuedAt(Math.floor(issuedAtMs / 1000))
    .setExpirationTime(Math.floor(expiresAtMs / 1000))
    .sign(secretKey);
};

const jwtPattern = /^[\w-]+\.[\w-]+\.[\w-]+$/;

const readAccessToken = async (token: string): Promise<JWTPayload> => {
  // jwtVerify throws a plain TypeError, not one of its own errors, for some characters outside base64url.
  if (!jwtPattern.test(token)) {
    throw new HttpError(401, "Invalid or expired access token.");
  }

  try {
    // Without the list, a token naming another algorithm fails as a TypeError, not as an invalid token.
    const { payload } = await jwtVerify(token, secretKey, { algorithms: [signingAlgorithm] });

    return payload;
  } catch (error) {
    if (error instanceof errors.JOSEError) {
      throw new HttpError(401, "Invalid or expired access token.");
    }

    throw error;
  }
};

export const verifyAccessToken = async (
  token: string,
): Promise<{
  userId: string;
  sessionId: string;
}> => {
  const payload = await readAccessToken(token);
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
