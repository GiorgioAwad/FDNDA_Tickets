-- Catálogo de horarios de membresía editable desde el panel (/admin/horarios).
CREATE TABLE "membership_schedule_catalogs" (
    "id" TEXT NOT NULL,
    "sucursalCode" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "profile" JSONB NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "updatedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "membership_schedule_catalogs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "membership_schedule_catalogs_sucursalCode_key_key"
    ON "membership_schedule_catalogs"("sucursalCode", "key");

CREATE TABLE "membership_schedule_catalog_changes" (
    "id" TEXT NOT NULL,
    "sucursalCode" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "actorEmail" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "membership_schedule_catalog_changes_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "membership_schedule_catalog_changes_sucursalCode_key_createdAt_idx"
    ON "membership_schedule_catalog_changes"("sucursalCode", "key", "createdAt");

-- Bitácora de acciones operativas del panel.
CREATE TABLE "admin_action_logs" (
    "id" TEXT NOT NULL,
    "actorEmail" TEXT NOT NULL,
    "area" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "targetId" TEXT,
    "reason" TEXT,
    "summary" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_action_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "admin_action_logs_area_createdAt_idx" ON "admin_action_logs"("area", "createdAt");
CREATE INDEX "admin_action_logs_targetId_idx" ON "admin_action_logs"("targetId");
