CREATE TYPE "StaffRole" AS ENUM ('ADMIN', 'MANAGER', 'VIEWER');

CREATE TYPE "UserAuditAction" AS ENUM (
    'USER_CREATED',
    'USER_DELETED',
    'ROLE_ADDED',
    'ROLE_REMOVED',
    'VENDOR_CATEGORY_ADDED',
    'VENDOR_CATEGORY_REMOVED',
    'PASSWORD_CHANGED'
);

ALTER TABLE "User"
  ADD COLUMN "name" TEXT,
  ALTER COLUMN "emailAddress" DROP NOT NULL;

CREATE TABLE "UserRole" (
    "userId" TEXT NOT NULL,
    "role" "StaffRole" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserRole_pkey" PRIMARY KEY ("userId", "role")
);

CREATE TABLE "ServiceCategory" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServiceCategory_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "VendorAssignment" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "serviceCategoryId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VendorAssignment_pkey" PRIMARY KEY ("id")
);

-- No foreign keys: audit records outlive the accounts they describe.
CREATE TABLE "UserAuditEvent" (
    "id" TEXT NOT NULL,
    "action" "UserAuditAction" NOT NULL,
    "actorUserId" TEXT,
    "actorName" TEXT NOT NULL,
    "targetUserId" TEXT NOT NULL,
    "targetName" TEXT,
    "targetPhoneNumber" TEXT,
    "detail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserAuditEvent_pkey" PRIMARY KEY ("id")
);

-- Prisma's schema can't express this index, so it exists only here.
CREATE UNIQUE INDEX "ServiceCategory_name_lower_key" ON "ServiceCategory"(lower("name"));
CREATE UNIQUE INDEX "VendorAssignment_userId_serviceCategoryId_key" ON "VendorAssignment"("userId", "serviceCategoryId");
CREATE INDEX "VendorAssignment_serviceCategoryId_idx" ON "VendorAssignment"("serviceCategoryId");

ALTER TABLE "UserRole" ADD CONSTRAINT "UserRole_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "VendorAssignment" ADD CONSTRAINT "VendorAssignment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "VendorAssignment" ADD CONSTRAINT "VendorAssignment_serviceCategoryId_fkey" FOREIGN KEY ("serviceCategoryId") REFERENCES "ServiceCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
