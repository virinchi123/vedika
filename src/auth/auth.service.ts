import { Prisma } from "../generated/prisma/client.js";

import { appConfig } from "../config/app.js";
import { findUniqueConstraintMessage } from "../lib/prisma-errors.js";
import { prisma } from "../lib/prisma.js";
import type { AuthenticatedRequestUser, PublicUser } from "./auth.types.js";
import { HttpError } from "./http-error.js";
import { hashPassword, verifyPassword } from "./password.js";
import {
  deriveRotatedRefreshToken,
  generateRefreshToken,
  hashRefreshToken,
  signAccessToken,
} from "./tokens.js";

const publicUserSelect = {
  id: true,
  emailAddress: true,
  phoneNumber: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.UserSelect;

const loginUserSelect = {
  ...publicUserSelect,
  passwordHash: true,
} satisfies Prisma.UserSelect;

type LoginUser = Prisma.UserGetPayload<{
  select: typeof loginUserSelect;
}>;

type AuthResponse = {
  accessToken: string;
  accessTokenExpiresAtMs: number;
  refreshToken: string;
  refreshTokenExpiresAtMs: number;
  sessionGeneration: number;
  user: PublicUser;
};

type SessionRecord = {
  id: string;
  userId: string;
  expiresAt: Date;
  revokedAt: Date | null;
  user: PublicUser;
};

const accessTokenTtlMs = appConfig.accessTokenTtlMinutes * 60 * 1000;
const refreshTokenTtlMs = appConfig.refreshTokenTtlDays * 24 * 60 * 60 * 1000;
const refreshReplayWindowMs = 5 * 60 * 1000;

const buildRefreshTokenExpiry = (): Date => {
  return new Date(Date.now() + refreshTokenTtlMs);
};

const toPublicUser = (user: LoginUser | PublicUser): PublicUser => {
  return {
    id: user.id,
    emailAddress: user.emailAddress,
    phoneNumber: user.phoneNumber,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
};

const issueSessionForUser = async (
  transactionClient: Prisma.TransactionClient,
  userId: string,
  deviceName: string | null,
): Promise<{
  sessionId: string;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
  sessionGeneration: number;
}> => {
  const refreshToken = generateRefreshToken();
  const refreshTokenExpiresAt = buildRefreshTokenExpiry();
  const session = await transactionClient.session.create({
    data: {
      userId,
      refreshTokenHash: hashRefreshToken(refreshToken),
      deviceName,
      expiresAt: refreshTokenExpiresAt,
    },
    select: {
      id: true,
      expiresAt: true,
    },
  });

  return {
    sessionId: session.id,
    refreshToken,
    refreshTokenExpiresAt: session.expiresAt,
    sessionGeneration: 0,
  };
};

const buildAuthResponse = async ({
  user,
  sessionId,
  refreshToken,
  refreshTokenExpiresAt,
  sessionGeneration,
}: {
  user: PublicUser;
  sessionId: string;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
  sessionGeneration: number;
}): Promise<AuthResponse> => {
  const accessTokenIssuedAtMs = Math.floor(Date.now() / 1000) * 1000;
  const accessTokenExpiresAtMs = accessTokenIssuedAtMs + accessTokenTtlMs;

  return {
    accessToken: await signAccessToken({
      userId: user.id,
      sessionId,
      issuedAtMs: accessTokenIssuedAtMs,
      expiresAtMs: accessTokenExpiresAtMs,
    }),
    accessTokenExpiresAtMs,
    refreshToken,
    refreshTokenExpiresAtMs: refreshTokenExpiresAt.getTime(),
    sessionGeneration,
    user,
  };
};

const registerUserConflictMessages = {
  emailAddress: "An account with that email already exists.",
} as const;

export const registerUser = async ({
  emailAddress,
  password,
  deviceName,
}: {
  emailAddress: string;
  password: string;
  deviceName: string | null;
}): Promise<AuthResponse> => {
  const passwordHash = await hashPassword(password);

  try {
    const result = await prisma.$transaction(async (transactionClient) => {
      const user = await transactionClient.user.create({
        data: {
          emailAddress,
          passwordHash,
        },
        select: publicUserSelect,
      });
      const session = await issueSessionForUser(transactionClient, user.id, deviceName);

      return {
        user,
        ...session,
      };
    });

    return buildAuthResponse(result);
  } catch (error) {
    const conflictMessage = findUniqueConstraintMessage(error, registerUserConflictMessages);
    if (conflictMessage !== null) {
      throw new HttpError(409, conflictMessage);
    }

    throw error;
  }
};

export const loginUser = async ({
  emailAddress,
  password,
  deviceName,
}: {
  emailAddress: string;
  password: string;
  deviceName: string | null;
}): Promise<AuthResponse> => {
  const result = await prisma.$transaction(async (transactionClient) => {
    // Credential rotation takes an UPDATE lock on this row. Holding a SHARE
    // lock through password verification and session creation ensures an
    // in-flight login is either created before rotation (and revoked by it) or
    // verifies only the newly committed password hash.
    const lockedUsers = await transactionClient.$queryRaw<Array<{ id: string }>>`
      SELECT "id"
      FROM "User"
      WHERE "emailAddress" = ${emailAddress}
      FOR SHARE
    `;
    const userId = lockedUsers[0]?.id;
    const user = userId
      ? await transactionClient.user.findUnique({
          where: { id: userId },
          select: loginUserSelect,
        })
      : null;

    if (!user || !(await verifyPassword(password, user.passwordHash))) {
      throw new HttpError(401, "Invalid email or password.");
    }

    const session = await issueSessionForUser(transactionClient, user.id, deviceName);
    return {
      user: toPublicUser(user),
      ...session,
    };
  });

  return buildAuthResponse(result);
};

const assertSessionIsActive = <T extends SessionRecord>(
  session: T | null,
  invalidMessage: string,
): T => {
  if (!session || session.revokedAt || session.expiresAt.getTime() <= Date.now()) {
    throw new HttpError(401, invalidMessage);
  }

  return session;
};

export const refreshAuthSession = async ({
  refreshToken,
  refreshRequestId,
  sessionGeneration,
  deviceName,
}: {
  refreshToken: string;
  refreshRequestId: string;
  sessionGeneration: number;
  deviceName: string | null;
}): Promise<AuthResponse> => {
  const refreshTokenHash = hashRefreshToken(refreshToken);
  const refreshTokenExpiresAt = buildRefreshTokenExpiry();
  const now = new Date();
  const replayExpiresAt = new Date(now.getTime() + refreshReplayWindowMs);

  const rotation = await prisma.$transaction(async (transactionClient) => {
    const currentSession = await transactionClient.session.findUnique({
      where: { refreshTokenHash },
      select: {
        id: true,
        userId: true,
        expiresAt: true,
        revokedAt: true,
        refreshGeneration: true,
        user: { select: publicUserSelect },
      },
    });

    if (currentSession !== null) {
      const activeSession = assertSessionIsActive(currentSession, "Invalid refresh token.");
      if (
        sessionGeneration !== currentSession.refreshGeneration ||
        currentSession.refreshGeneration >= 2_147_483_647
      ) {
        throw new HttpError(401, "Invalid refresh token.");
      }

      const nextSessionGeneration = currentSession.refreshGeneration + 1;
      const nextRefreshToken = deriveRotatedRefreshToken({
        sessionId: currentSession.id,
        nextSessionGeneration,
        refreshRequestId,
        previousRefreshToken: refreshToken,
        deviceName,
      });
      const nextRefreshTokenHash = hashRefreshToken(nextRefreshToken);

      // The old hash and generation are both part of the write predicate.
      // PostgreSQL rechecks them after waiting on a concurrent updater, so only
      // one distinct request can advance a generation.
      const rotated = await transactionClient.session.updateMany({
        where: {
          id: currentSession.id,
          refreshTokenHash,
          refreshGeneration: currentSession.refreshGeneration,
          revokedAt: null,
          expiresAt: { gt: now },
        },
        data: {
          refreshTokenHash: nextRefreshTokenHash,
          refreshGeneration: nextSessionGeneration,
          deviceName: deviceName ?? undefined,
          expiresAt: refreshTokenExpiresAt,
        },
      });

      if (rotated.count === 1) {
        // Keep exactly one bounded replay record per session. Advancing again
        // atomically evicts the older generation's recovery path.
        await transactionClient.refreshTokenReplay.upsert({
          where: { sessionId: currentSession.id },
          create: {
            previousRefreshTokenHash: refreshTokenHash,
            sessionId: currentSession.id,
            refreshRequestId,
            requestSessionGeneration: currentSession.refreshGeneration,
            nextRefreshTokenHash,
            nextRefreshTokenExpiresAt: refreshTokenExpiresAt,
            replayExpiresAt,
          },
          update: {
            previousRefreshTokenHash: refreshTokenHash,
            refreshRequestId,
            requestSessionGeneration: currentSession.refreshGeneration,
            nextRefreshTokenHash,
            nextRefreshTokenExpiresAt: refreshTokenExpiresAt,
            replayExpiresAt,
            createdAt: now,
          },
        });

        return {
          user: activeSession.user,
          sessionId: activeSession.id,
          refreshToken: nextRefreshToken,
          refreshTokenExpiresAt,
          sessionGeneration: nextSessionGeneration,
        };
      }
    }

    // A request may arrive after its first 200 response was committed but lost,
    // or may have waited behind that request's compare-and-swap. Only the exact
    // old token, request id, generation, and request payload can recover it.
    const replay = await transactionClient.refreshTokenReplay.findUnique({
      where: { previousRefreshTokenHash: refreshTokenHash },
      select: {
        refreshRequestId: true,
        requestSessionGeneration: true,
        nextRefreshTokenHash: true,
        nextRefreshTokenExpiresAt: true,
        replayExpiresAt: true,
        session: {
          select: {
            id: true,
            userId: true,
            refreshTokenHash: true,
            refreshGeneration: true,
            expiresAt: true,
            revokedAt: true,
            user: { select: publicUserSelect },
          },
        },
      },
    });

    if (
      replay === null ||
      replay.refreshRequestId !== refreshRequestId ||
      replay.requestSessionGeneration !== sessionGeneration ||
      replay.replayExpiresAt.getTime() <= now.getTime()
    ) {
      throw new HttpError(401, "Invalid refresh token.");
    }

    const replaySession = assertSessionIsActive(replay.session, "Invalid refresh token.");
    const nextSessionGeneration = sessionGeneration + 1;
    const recoveredRefreshToken = deriveRotatedRefreshToken({
      sessionId: replaySession.id,
      nextSessionGeneration,
      refreshRequestId,
      previousRefreshToken: refreshToken,
      deviceName,
    });
    const recoveredHash = hashRefreshToken(recoveredRefreshToken);
    if (
      replaySession.refreshGeneration !== nextSessionGeneration ||
      replaySession.refreshTokenHash !== recoveredHash ||
      replay.nextRefreshTokenHash !== recoveredHash ||
      replay.nextRefreshTokenExpiresAt.getTime() !== replaySession.expiresAt.getTime()
    ) {
      throw new HttpError(401, "Invalid refresh token.");
    }

    return {
      user: replaySession.user,
      sessionId: replaySession.id,
      refreshToken: recoveredRefreshToken,
      refreshTokenExpiresAt: replay.nextRefreshTokenExpiresAt,
      sessionGeneration: nextSessionGeneration,
    };
  });

  return buildAuthResponse(rotation);
};

export const revokeAuthSession = async (refreshToken: string): Promise<void> => {
  const refreshTokenHash = hashRefreshToken(refreshToken);
  await prisma.$transaction(async (transactionClient) => {
    const replay = await transactionClient.refreshTokenReplay.findUnique({
      where: { previousRefreshTokenHash: refreshTokenHash },
      select: { sessionId: true },
    });
    await transactionClient.session.updateMany({
      where: {
        revokedAt: null,
        OR: [
          { refreshTokenHash },
          ...(replay ? [{ id: replay.sessionId }] : []),
        ],
      },
      data: {
        revokedAt: new Date(),
      },
    });
  });
};

export const getAuthenticatedUser = async ({
  sessionId,
  userId,
}: {
  sessionId: string;
  userId: string;
}): Promise<AuthenticatedRequestUser> => {
  const session = await prisma.session.findUnique({
    where: {
      id: sessionId,
    },
    select: {
      id: true,
      userId: true,
      expiresAt: true,
      revokedAt: true,
      user: {
        select: publicUserSelect,
      },
    },
  });

  const activeSession = assertSessionIsActive(session, "Invalid or expired access token.");

  if (activeSession.userId !== userId) {
    throw new HttpError(401, "Invalid or expired access token.");
  }

  return {
    ...activeSession.user,
    sessionId: activeSession.id,
  };
};

export const serializeUser = (user: PublicUser): PublicUser => ({
  id: user.id,
  emailAddress: user.emailAddress,
  phoneNumber: user.phoneNumber,
  createdAt: user.createdAt,
  updatedAt: user.updatedAt,
});
