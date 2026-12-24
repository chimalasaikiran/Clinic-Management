-- ABDM record sharing (M2), linking: link tokens per HIP and ABHA address, care contexts linked to ABHA addresses,
-- patient-started link requests with a hashed one-time code, and the SMS notices sent for patients without an ABHA.
-- Also the MSG91 template a branch uses to send that code.
-- CreateEnum
CREATE TYPE "abdm_link_token_status" AS ENUM ('requested', 'issued', 'refused');

-- CreateEnum
CREATE TYPE "abdm_care_context_link_status" AS ENUM ('pending', 'linked', 'failed');

-- CreateEnum
CREATE TYPE "abdm_link_request_status" AS ENUM ('discovered', 'otp_sent', 'linked', 'failed', 'expired');

-- AlterTable
ALTER TABLE "abdm_facilities" ADD COLUMN     "link_otp_template_ref" VARCHAR(120);

-- CreateTable
CREATE TABLE "abdm_link_tokens" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "facility_id" VARCHAR(50) NOT NULL,
    "patient_id" UUID NOT NULL,
    "abha_address" VARCHAR(100) NOT NULL,
    "status" "abdm_link_token_status" NOT NULL DEFAULT 'requested',
    "token" TEXT,
    "expires_at" TIMESTAMPTZ(6),
    "transaction_id" UUID,
    "error_code" VARCHAR(60),
    "error_message" VARCHAR(500),
    "requested_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "issued_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "abdm_link_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "abdm_care_context_links" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "facility_id" VARCHAR(50) NOT NULL,
    "patient_id" UUID NOT NULL,
    "encounter_id" UUID NOT NULL,
    "abha_address" VARCHAR(100) NOT NULL,
    "source" VARCHAR(20) NOT NULL,
    "status" "abdm_care_context_link_status" NOT NULL,
    "hi_types" VARCHAR(40)[] DEFAULT ARRAY[]::VARCHAR(40)[],
    "notify_hi_types" VARCHAR(40)[] DEFAULT ARRAY[]::VARCHAR(40)[],
    "transaction_id" UUID,
    "notify_transaction_id" UUID,
    "linked_at" TIMESTAMPTZ(6),
    "checked_at" TIMESTAMPTZ(6),
    "error_code" VARCHAR(60),
    "error_message" VARCHAR(500),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "abdm_care_context_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "abdm_link_requests" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "facility_id" VARCHAR(50) NOT NULL,
    "abdm_transaction_id" VARCHAR(64) NOT NULL,
    "abha_address" VARCHAR(100) NOT NULL,
    "patient_id" UUID,
    "matched_by" VARCHAR(20)[] DEFAULT ARRAY[]::VARCHAR(20)[],
    "offered" UUID[] DEFAULT ARRAY[]::UUID[],
    "selected" UUID[] DEFAULT ARRAY[]::UUID[],
    "status" "abdm_link_request_status" NOT NULL,
    "link_reference" UUID,
    "otp_hash" VARCHAR(64),
    "otp_expires_at" TIMESTAMPTZ(6),
    "otp_sends" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error_code" VARCHAR(60),
    "error_message" VARCHAR(500),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "abdm_link_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "abdm_sms_notices" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "facility_id" VARCHAR(50) NOT NULL,
    "patient_id" UUID NOT NULL,
    "encounter_id" UUID NOT NULL,
    "transaction_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "abdm_sms_notices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "abdm_link_tokens_transaction_id_idx" ON "abdm_link_tokens"("transaction_id");

-- CreateIndex
CREATE INDEX "abdm_link_tokens_org_id_patient_id_idx" ON "abdm_link_tokens"("org_id", "patient_id");

-- CreateIndex
CREATE UNIQUE INDEX "abdm_link_tokens_facility_id_patient_id_abha_address_key" ON "abdm_link_tokens"("facility_id", "patient_id", "abha_address");

-- CreateIndex
CREATE INDEX "abdm_care_context_links_org_id_patient_id_idx" ON "abdm_care_context_links"("org_id", "patient_id");

-- CreateIndex
CREATE INDEX "abdm_care_context_links_transaction_id_idx" ON "abdm_care_context_links"("transaction_id");

-- CreateIndex
CREATE INDEX "abdm_care_context_links_notify_transaction_id_idx" ON "abdm_care_context_links"("notify_transaction_id");

-- CreateIndex
CREATE INDEX "abdm_care_context_links_status_checked_at_idx" ON "abdm_care_context_links"("status", "checked_at");

-- CreateIndex
CREATE UNIQUE INDEX "abdm_care_context_links_encounter_id_abha_address_key" ON "abdm_care_context_links"("encounter_id", "abha_address");

-- CreateIndex
CREATE UNIQUE INDEX "abdm_link_requests_link_reference_key" ON "abdm_link_requests"("link_reference");

-- CreateIndex
CREATE INDEX "abdm_link_requests_org_id_created_at_idx" ON "abdm_link_requests"("org_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "abdm_link_requests_facility_id_abdm_transaction_id_key" ON "abdm_link_requests"("facility_id", "abdm_transaction_id");

-- CreateIndex
CREATE UNIQUE INDEX "abdm_sms_notices_encounter_id_key" ON "abdm_sms_notices"("encounter_id");

-- CreateIndex
CREATE INDEX "abdm_sms_notices_org_id_patient_id_idx" ON "abdm_sms_notices"("org_id", "patient_id");

-- AddForeignKey
ALTER TABLE "abdm_link_tokens" ADD CONSTRAINT "abdm_link_tokens_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_link_tokens" ADD CONSTRAINT "abdm_link_tokens_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_care_context_links" ADD CONSTRAINT "abdm_care_context_links_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_care_context_links" ADD CONSTRAINT "abdm_care_context_links_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_care_context_links" ADD CONSTRAINT "abdm_care_context_links_encounter_id_fkey" FOREIGN KEY ("encounter_id") REFERENCES "encounters"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_link_requests" ADD CONSTRAINT "abdm_link_requests_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_link_requests" ADD CONSTRAINT "abdm_link_requests_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_sms_notices" ADD CONSTRAINT "abdm_sms_notices_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_sms_notices" ADD CONSTRAINT "abdm_sms_notices_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_sms_notices" ADD CONSTRAINT "abdm_sms_notices_encounter_id_fkey" FOREIGN KEY ("encounter_id") REFERENCES "encounters"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

