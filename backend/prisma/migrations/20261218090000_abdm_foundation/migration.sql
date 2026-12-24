-- CreateEnum
CREATE TYPE "abdm_transaction_status" AS ENUM ('queued', 'sending', 'accepted', 'completed', 'failed', 'unknown', 'timed_out');

-- CreateEnum
CREATE TYPE "abdm_callback_status" AS ENUM ('received', 'processing', 'processed', 'unhandled', 'failed');

-- CreateTable
CREATE TABLE "abdm_facilities" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "facility_id" VARCHAR(50) NOT NULL,
    "hip_enabled" BOOLEAN NOT NULL DEFAULT false,
    "hiu_enabled" BOOLEAN NOT NULL DEFAULT false,
    "abdm_name" VARCHAR(200),
    "linked_as_hip" BOOLEAN NOT NULL DEFAULT false,
    "linked_as_hiu" BOOLEAN NOT NULL DEFAULT false,
    "abdm_active" BOOLEAN,
    "last_checked_at" TIMESTAMPTZ(6),
    "last_error" VARCHAR(500),
    "created_by" UUID NOT NULL,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "abdm_facilities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "abdm_transactions" (
    "id" UUID NOT NULL,
    "org_id" UUID,
    "branch_id" UUID,
    "facility_id" VARCHAR(50),
    "request_id" UUID NOT NULL,
    "previous_request_ids" UUID[] DEFAULT ARRAY[]::UUID[],
    "operation" VARCHAR(80) NOT NULL,
    "method" VARCHAR(6) NOT NULL,
    "path" VARCHAR(200) NOT NULL,
    "expects_callback" BOOLEAN NOT NULL DEFAULT true,
    "status" "abdm_transaction_status" NOT NULL DEFAULT 'queued',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "payload" TEXT,
    "http_status" INTEGER,
    "error_code" VARCHAR(60),
    "error_message" VARCHAR(500),
    "accepted_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "failed_at" TIMESTAMPTZ(6),
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "abdm_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "abdm_callbacks" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "facility_id" VARCHAR(50) NOT NULL,
    "request_id" VARCHAR(64) NOT NULL,
    "path" VARCHAR(200) NOT NULL,
    "transaction_id" UUID,
    "status" "abdm_callback_status" NOT NULL DEFAULT 'received',
    "header_names" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "body" TEXT,
    "error_code" VARCHAR(60),
    "error_message" VARCHAR(500),
    "received_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimed_at" TIMESTAMPTZ(6),
    "processed_at" TIMESTAMPTZ(6),

    CONSTRAINT "abdm_callbacks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "abdm_facilities_branch_id_key" ON "abdm_facilities"("branch_id");

-- CreateIndex
CREATE UNIQUE INDEX "abdm_facilities_facility_id_key" ON "abdm_facilities"("facility_id");

-- CreateIndex
CREATE INDEX "abdm_facilities_org_id_idx" ON "abdm_facilities"("org_id");

-- CreateIndex
CREATE INDEX "abdm_facilities_created_by_idx" ON "abdm_facilities"("created_by");

-- CreateIndex
CREATE INDEX "abdm_facilities_updated_by_idx" ON "abdm_facilities"("updated_by");

-- CreateIndex
CREATE UNIQUE INDEX "abdm_transactions_request_id_key" ON "abdm_transactions"("request_id");

-- CreateIndex
CREATE INDEX "abdm_transactions_status_next_attempt_at_idx" ON "abdm_transactions"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "abdm_transactions_org_id_created_at_idx" ON "abdm_transactions"("org_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "abdm_transactions_created_by_idx" ON "abdm_transactions"("created_by");

-- CreateIndex
CREATE UNIQUE INDEX "abdm_callbacks_request_id_key" ON "abdm_callbacks"("request_id");

-- CreateIndex
CREATE INDEX "abdm_callbacks_org_id_received_at_idx" ON "abdm_callbacks"("org_id", "received_at" DESC);

-- CreateIndex
CREATE INDEX "abdm_callbacks_transaction_id_idx" ON "abdm_callbacks"("transaction_id");

-- CreateIndex
CREATE INDEX "abdm_callbacks_status_idx" ON "abdm_callbacks"("status");

-- AddForeignKey
ALTER TABLE "abdm_facilities" ADD CONSTRAINT "abdm_facilities_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_facilities" ADD CONSTRAINT "abdm_facilities_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_facilities" ADD CONSTRAINT "abdm_facilities_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_facilities" ADD CONSTRAINT "abdm_facilities_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_transactions" ADD CONSTRAINT "abdm_transactions_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_transactions" ADD CONSTRAINT "abdm_transactions_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_callbacks" ADD CONSTRAINT "abdm_callbacks_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_callbacks" ADD CONSTRAINT "abdm_callbacks_transaction_id_fkey" FOREIGN KEY ("transaction_id") REFERENCES "abdm_transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- ─── Rules the application also checks, kept here so no other writer can break them ─

ALTER TABLE "abdm_facilities" ADD CONSTRAINT "abdm_facilities_facility_id_trimmed" CHECK ("facility_id" = btrim("facility_id") AND char_length("facility_id") BETWEEN 3 AND 50);
ALTER TABLE "abdm_transactions" ADD CONSTRAINT "abdm_transactions_attempts" CHECK ("attempts" >= 0);
ALTER TABLE "abdm_transactions" ADD CONSTRAINT "abdm_transactions_completed" CHECK (("status" = 'completed') <= ("completed_at" IS NOT NULL));
ALTER TABLE "abdm_transactions" ADD CONSTRAINT "abdm_transactions_failed" CHECK (("status" = 'failed') <= ("failed_at" IS NOT NULL));

-- New permission. Owner-level (system) roles hold every permission; other roles are given it in Role Management.
INSERT INTO "role_permissions" ("role_id", "permission")
SELECT r."id", 'abdm.manage' FROM "roles" r
WHERE r."is_system" = true
ON CONFLICT DO NOTHING;
