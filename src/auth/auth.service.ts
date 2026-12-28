import type { Prisma, StaffRole } from "../generated/prisma/client.js";

import { appConfig } from "../config/app.js";
import { prisma } from "../lib/prisma.js";
import { recordUserAudit } from "../user/user-audit.js";
import { publicUserSelect, toAuditActor, toPublicUser, type PublicUserRecord } from "../user/user.service.js";
import type { AuthenticatedRequestUser, PublicUser } from "./auth.types.js";
import type { LoginIdentifier } from "./auth.validation.js";
import { HttpError } from "./http-error.js";
import { hashPassword, unmatchablePasswordHash, verifyPassword } from "./password.js";
import { loginFailures } from "./rate-limit.js";
import { generateRefreshToken, hashRefreshToken, signAccessToken } from "./tokens.js";

type AuthResponse = {
  accessToken: string;
  accessTokenExpiresAtMs: number;
  refreshToken: string;
  refreshTokenExpiresAtMs: number;
  user: PublicUser;
};

type SessionRecord = {
  id: string;
  userId: string;
  expiresAt: Date;
  revokedAt: Date | null;
  // Prisma's types say this is never null. It is when the user is deleted during the load, because
  // Prisma reads the session and its user in separate queries.
  user: PublicUserRecord | null;
};

type ActiveSession = SessionRecord & { user: PublicUserRecord };

const accessTokenTtlMs = appConfig.accessTokenTtlMinutes * 60 * 1000;
const refreshTokenTtlMs = appConfig.refreshTokenTtlDays * 24 * 60 * 60 * 1000;

const buildRefreshTokenExpiry = (): Date => {
  return new Date(Date.now() + refreshTokenTtlMs);
};

const issueSessionForUser = async (
  transactionClient: Prisma.TransactionClient,
  userId: string,
  deviceName: string | null,
): Promise<{
  sessionId: string;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
  user: PublicUserRecord;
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
      user: {
        select: publicUserSelect,
      },
    },
  });

  return {
    sessionId: session.id,
    refreshToken,
    refreshTokenExpiresAt: session.expiresAt,
    user: session.user,
  };
};

const buildAuthResponse = async ({
  user,
  sessionId,
  refreshToken,
  refreshTokenExpiresAt,
}: {
  user: PublicUser;
  sessionId: string;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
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
    user,
  };
};

const invalidSignInDetails = (): HttpError => new HttpError(401, "Invalid sign-in details.");

export const loginUser = async ({
  identifier,
  password,
  deviceName,
}: {
  identifier: LoginIdentifier;
  password: string;
  deviceName: string | null;
}): Promise<AuthResponse> => {
  const failureKey = "phoneNumber" in identifier ? identifier.phoneNumber : identifier.emailAddress;

  // Once locked, there is no slow check to hide how long a query takes, so none runs.
  loginFailures.assertAllowed(failureKey);

  // Loads only what the check needs, so known and unknown accounts take the same queries.
  const credentials = await prisma.user.findUnique({
    where: identifier,
    select: {
      id: true,
      passwordHash: true,
    },
  });

  // Counted before the slow check, with nothing awaited in between, so simultaneous guesses can't
  // slip past the limit. Counted after the query, so a database failure doesn't use up attempts.
  loginFailures.assertAllowed(failureKey);
  loginFailures.recordFailure(failureKey);

  // Unknown accounts get the same work and the same answer as known ones.
  const isPasswordCorrect = await verifyPassword(password, credentials?.passwordHash ?? unmatchablePasswordHash);

  if (!credentials || !isPasswordCorrect) {
    throw invalidSignInDetails();
  }

  const session = await prisma
    .$transaction(async (transactionClient) => {
      // Refuses the sign-in if the password changed or the account was deleted during the check. The row
      // lock makes a password change wait for this session, so that it can delete it.
      const unchangedUsers = await transactionClient.$queryRaw<unknown[]>`
        SELECT 1 FROM "User" WHERE id = ${credentials.id} AND "passwordHash" = ${credentials.passwordHash} FOR SHARE
      `;

      return unchangedUsers.length === 0
        ? null
        : issueSessionForUser(transactionClient, credentials.id, deviceName);
    })
    .catch((error: unknown) => {
      // The password was right, so a database failure doesn't use up attempts.
      loginFailures.clear(failureKey);
      throw error;
    });

  // Still counted as a failure, like any other wrong password.
  if (session === null) {
    throw invalidSignInDetails();
  }

  loginFailures.clear(failureKey);

  return buildAuthResponse({ ...session, user: toPublicUser(session.user) });
};

const incorrectCurrentPassword = (): HttpError => new HttpError(400, "Current password is incorrect.");

// Follows loginUser: the order of the steps matters for the same reasons.
export const changePassword = async (
  user: AuthenticatedRequestUser,
  { currentPassword, newPassword }: { currentPassword: string; newPassword: string },
): Promise<void> => {
  // The key that this user's sign-ins use, so both share one count.
  const failureKey = user.phoneNumber ?? user.emailAddress ?? user.id;

  loginFailures.assertAllowed(failureKey);

  const credentials = await prisma.user.findUnique({
    where: { id: user.id },
    select: { passwordHash: true },
  });

  // The account was deleted after the access token was checked.
  if (credentials === null) {
    throw new HttpError(401, "Invalid or expired access token.");
  }

  loginFailures.assertAllowed(failureKey);
  loginFailures.recordFailure(failureKey);

  if (!(await verifyPassword(currentPassword, credentials.passwordHash))) {
    throw incorrectCurrentPassword();
  }

  // Slow, so it runs before the transaction locks the user.
  const passwordHash = await hashPassword(newPassword);

  const isChanged = await prisma
    .$transaction(async (transactionClient) => {
      // Matches nothing if the password changed or the account was deleted during the check. It waits for a
      // sign-in that is storing its session, so that the session is there to be deleted below.
      const { count } = await transactionClient.user.updateMany({
        where: { id: user.id, passwordHash: credentials.passwordHash },
        data: { passwordHash },
      });

      if (count === 0) {
        return false;
      }

      await transactionClient.session.deleteMany({ where: { userId: user.id, id: { not: user.sessionId } } });
      await recordUserAudit(transactionClient, {
        action: "PASSWORD_CHANGED",
        actor: toAuditActor(user),
        target: user,
      });

      return true;
    })
    .catch((error: unknown) => {
      loginFailures.clear(failureKey);
      throw error;
    });

  if (!isChanged) {
    throw incorrectCurrentPassword();
  }

  loginFailures.clear(failureKey);
};

// Whitelisted means that a user has this number. There is no separate list.
export const isPhoneWhitelisted = async (phoneNumber: string): Promise<boolean> => {
  const user = await prisma.user.findUnique({
    where: { phoneNumber },
    select: { id: true },
  });

  return user !== null;
};

const loadSessionByRefreshToken = async (refreshToken: string): Promise<SessionRecord | null> => {
  return prisma.session.findUnique({
    where: {
      refreshTokenHash: hashRefreshToken(refreshToken),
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
};

const assertSessionIsActive = (session: SessionRecord | null, invalidMessage: string): ActiveSession => {
  if (!session?.user || session.revokedAt || session.expiresAt.getTime() <= Date.now()) {
    throw new HttpError(401, invalidMessage);
  }

  return { ...session, user: session.user };
};

export const refreshAuthSession = async ({
  refreshToken,
  deviceName,
}: {
  refreshToken: string;
  deviceName: string | null;
}): Promise<AuthResponse> => {
  const invalidMessage = "Invalid refresh token.";
  const session = assertSessionIsActive(await loadSessionByRefreshToken(refreshToken), invalidMessage);
  const nextRefreshToken = generateRefreshToken();
  const refreshTokenExpiresAt = buildRefreshTokenExpiry();

  // Matches nothing if another refresh, a sign-out or a deletion got there first.
  const { count } = await prisma.session.updateMany({
    where: {
      id: session.id,
      refreshTokenHash: hashRefreshToken(refreshToken),
      revokedAt: null,
    },
    data: {
      refreshTokenHash: hashRefreshToken(nextRefreshToken),
      deviceName: deviceName ?? undefined,
      expiresAt: refreshTokenExpiresAt,
    },
  });

  if (count === 0) {
    throw new HttpError(401, invalidMessage);
  }

  return buildAuthResponse({
    user: toPublicUser(session.user),
    sessionId: session.id,
    refreshToken: nextRefreshToken,
    refreshTokenExpiresAt,
  });
};

export const revokeAuthSession = async (refreshToken: string): Promise<void> => {
  await prisma.session.updateMany({
    where: {
      refreshTokenHash: hashRefreshToken(refreshToken),
      revokedAt: null,
    },
    data: {
      revokedAt: new Date(),
    },
  });
};

type SessionRow = {
  id: string;
  userId: string;
  expiresAt: Date;
  revokedAt: Date | null;
  name: string | null;
  emailAddress: string | null;
  phoneNumber: string | null;
  createdAt: Date;
  updatedAt: Date;
  staffRoles: StaffRole[];
  vendorAssignmentIds: string[];
};

// One statement, so it sees the session, the user and their roles at one moment. Prisma would read them in
// separate queries, and a user deleted in between would look like one without roles.
const loadSessionById = async (sessionId: string): Promise<SessionRecord | null> => {
  const [row] = await prisma.$queryRaw<SessionRow[]>`
    SELECT
      s.id, s."userId", s."expiresAt", s."revokedAt",
      u.name, u."emailAddress", u."phoneNumber", u."createdAt", u."updatedAt",
      ARRAY(SELECT r.role::text FROM "UserRole" r WHERE r."userId" = u.id) AS "staffRoles",
      ARRAY(SELECT v.id FROM "VendorAssignment" v WHERE v."userId" = u.id LIMIT 1) AS "vendorAssignmentIds"
    FROM "Session" s
    JOIN "User" u ON u.id = s."userId"
    WHERE s.id = ${sessionId}
  `;

  if (row === undefined) {
    return null;
  }

  const { id, userId, expiresAt, revokedAt, staffRoles, vendorAssignmentIds, ...user } = row;

  return {
    id,
    userId,
    expiresAt,
    revokedAt,
    user: {
      ...user,
      id: userId,
      roles: staffRoles.map((role) => ({ role })),
      vendorAssignments: vendorAssignmentIds.map((assignmentId) => ({ id: assignmentId })),
    },
  };
};

export const getAuthenticatedUser = async ({
  sessionId,
  userId,
}: {
  sessionId: string;
  userId: string;
}): Promise<AuthenticatedRequestUser> => {
  const activeSession = assertSessionIsActive(
    await loadSessionById(sessionId),
    "Invalid or expired access token.",
  );

  if (activeSession.userId !== userId) {
    throw new HttpError(401, "Invalid or expired access token.");
  }

  return {
    ...toPublicUser(activeSession.user),
    sessionId: activeSession.id,
  };
};

export const serializeUser = (user: PublicUser): PublicUser => ({
  id: user.id,
  name: user.name,
  emailAddress: user.emailAddress,
  phoneNumber: user.phoneNumber,
  roles: user.roles,
  createdAt: user.createdAt,
  updatedAt: user.updatedAt,
});
