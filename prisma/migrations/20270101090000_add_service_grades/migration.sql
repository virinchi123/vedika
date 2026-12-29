CREATE TABLE "ServiceGrade" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServiceGrade_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ServiceCategoryGrade" (
    "id" TEXT NOT NULL,
    "serviceCategoryId" TEXT NOT NULL,
    "serviceGradeId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServiceCategoryGrade_pkey" PRIMARY KEY ("id")
);

-- Prisma's schema can't express this index, so it exists only here.
CREATE UNIQUE INDEX "ServiceGrade_name_lower_key" ON "ServiceGrade"(lower("name"));
CREATE UNIQUE INDEX "ServiceCategoryGrade_serviceCategoryId_serviceGradeId_key" ON "ServiceCategoryGrade"("serviceCategoryId", "serviceGradeId");
CREATE INDEX "ServiceCategoryGrade_serviceGradeId_idx" ON "ServiceCategoryGrade"("serviceGradeId");

ALTER TABLE "ServiceCategoryGrade" ADD CONSTRAINT "ServiceCategoryGrade_serviceCategoryId_fkey" FOREIGN KEY ("serviceCategoryId") REFERENCES "ServiceCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ServiceCategoryGrade" ADD CONSTRAINT "ServiceCategoryGrade_serviceGradeId_fkey" FOREIGN KEY ("serviceGradeId") REFERENCES "ServiceGrade"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
