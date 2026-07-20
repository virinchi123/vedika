ALTER TABLE "Session"
ADD COLUMN "refreshGeneration" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "Session"
ADD CONSTRAINT "Session_refreshGeneration_check"
CHECK ("refreshGeneration" >= 0);

CREATE TABLE "RefreshTokenReplay" (
    "previousRefreshTokenHash" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "refreshRequestId" TEXT NOT NULL,
    "requestSessionGeneration" INTEGER NOT NULL,
    "nextRefreshTokenHash" TEXT NOT NULL,
    "nextRefreshTokenExpiresAt" TIMESTAMP(3) NOT NULL,
    "replayExpiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RefreshTokenReplay_pkey" PRIMARY KEY ("previousRefreshTokenHash"),
    CONSTRAINT "RefreshTokenReplay_requestSessionGeneration_check"
      CHECK ("requestSessionGeneration" >= 0)
);

CREATE UNIQUE INDEX "RefreshTokenReplay_sessionId_key"
ON "RefreshTokenReplay"("sessionId");

CREATE INDEX "RefreshTokenReplay_replayExpiresAt_idx"
ON "RefreshTokenReplay"("replayExpiresAt");

ALTER TABLE "RefreshTokenReplay"
ADD CONSTRAINT "RefreshTokenReplay_sessionId_fkey"
FOREIGN KEY ("sessionId") REFERENCES "Session"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
