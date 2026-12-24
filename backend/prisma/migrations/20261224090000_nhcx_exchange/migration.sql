-- NHCX exchange: one provider participant per branch (its key and self-signed certificate, and the participant code
-- NHCX issues), insurers' and TPAs' participant codes, and the log of messages sent and received.
-- CreateEnum
CREATE TYPE "nhcx_direction" AS ENUM ('outgoing', 'incoming');

-- CreateEnum
CREATE TYPE "nhcx_message_status" AS ENUM ('queued', 'sending', 'accepted', 'failed', 'unknown', 'received', 'processed', 'unhandled');

-- AlterTable
ALTER TABLE "insurance_partners" ADD COLUMN     "nhcx_code" VARCHAR(80);

-- CreateTable
CREATE TABLE "nhcx_participants" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "facility_id" VARCHAR(50) NOT NULL,
    "participant_code" VARCHAR(80),
    "private_key" TEXT NOT NULL,
    "certificate" TEXT NOT NULL,
    "certificate_expires_at" TIMESTAMPTZ(6) NOT NULL,
    "registry_status" VARCHAR(40),
    "registry_endpoint" VARCHAR(500),
    "registry_cert_matches" BOOLEAN,
    "last_checked_at" TIMESTAMPTZ(6),
    "last_error" VARCHAR(500),
    "created_by" UUID NOT NULL,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "nhcx_participants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nhcx_messages" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "direction" "nhcx_direction" NOT NULL,
    "action" VARCHAR(60) NOT NULL,
    "sender_code" VARCHAR(80) NOT NULL,
    "recipient_code" VARCHAR(80) NOT NULL,
    "api_call_id" VARCHAR(64) NOT NULL,
    "correlation_id" VARCHAR(64) NOT NULL,
    "workflow_id" VARCHAR(40),
    "protocol_status" VARCHAR(30) NOT NULL,
    "status" "nhcx_message_status" NOT NULL,
    "claim_id" UUID,
    "policy_id" UUID,
    "payload" TEXT,
    "http_status" INTEGER,
    "error_code" VARCHAR(60),
    "error_message" VARCHAR(500),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "accepted_at" TIMESTAMPTZ(6),
    "processed_at" TIMESTAMPTZ(6),
    "claimed_at" TIMESTAMPTZ(6),
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "nhcx_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "nhcx_participants_branch_id_key" ON "nhcx_participants"("branch_id");

-- CreateIndex
CREATE UNIQUE INDEX "nhcx_participants_participant_code_key" ON "nhcx_participants"("participant_code");

-- CreateIndex
CREATE INDEX "nhcx_participants_org_id_idx" ON "nhcx_participants"("org_id");

-- CreateIndex
CREATE INDEX "nhcx_messages_status_next_attempt_at_idx" ON "nhcx_messages"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "nhcx_messages_correlation_id_idx" ON "nhcx_messages"("correlation_id");

-- CreateIndex
CREATE INDEX "nhcx_messages_org_id_created_at_idx" ON "nhcx_messages"("org_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "nhcx_messages_claim_id_idx" ON "nhcx_messages"("claim_id");

-- CreateIndex
CREATE UNIQUE INDEX "nhcx_messages_direction_api_call_id_key" ON "nhcx_messages"("direction", "api_call_id");

-- CreateIndex
CREATE UNIQUE INDEX "insurance_partners_org_id_nhcx_code_key" ON "insurance_partners"("org_id", "nhcx_code");

-- AddForeignKey
ALTER TABLE "nhcx_participants" ADD CONSTRAINT "nhcx_participants_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nhcx_messages" ADD CONSTRAINT "nhcx_messages_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nhcx_messages" ADD CONSTRAINT "nhcx_messages_claim_id_fkey" FOREIGN KEY ("claim_id") REFERENCES "insurance_claims"("id") ON DELETE SET NULL ON UPDATE CASCADE;

