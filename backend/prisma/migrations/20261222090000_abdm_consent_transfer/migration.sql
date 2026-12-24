-- ABDM record sharing (M2), consent and transfer: consent artefacts received as HIP (stored whole, encrypted), each
-- health-information request and its encrypted push, and the disclosure log of every record type sent.

-- CreateEnum
CREATE TYPE "abdm_consent_status" AS ENUM ('granted', 'revoked', 'expired', 'denied');

-- CreateEnum
CREATE TYPE "abdm_transfer_status" AS ENUM ('acknowledged', 'sending', 'transferred', 'failed');

-- CreateEnum
CREATE TYPE "abdm_disclosure_status" AS ENUM ('delivered', 'errored');

-- CreateTable
CREATE TABLE "abdm_consents" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "facility_id" VARCHAR(50) NOT NULL,
    "consent_id" VARCHAR(64) NOT NULL,
    "status" "abdm_consent_status" NOT NULL,
    "abha_address" VARCHAR(100) NOT NULL,
    "patient_id" UUID,
    "hi_types" VARCHAR(40)[] DEFAULT ARRAY[]::VARCHAR(40)[],
    "care_contexts" VARCHAR(64)[] DEFAULT ARRAY[]::VARCHAR(64)[],
    "date_from" TIMESTAMPTZ(6) NOT NULL,
    "date_to" TIMESTAMPTZ(6) NOT NULL,
    "erase_at" TIMESTAMPTZ(6) NOT NULL,
    "purpose_code" VARCHAR(40),
    "purpose_text" VARCHAR(200),
    "hiu_id" VARCHAR(80),
    "hiu_name" VARCHAR(200),
    "requester_name" VARCHAR(200),
    "detail" TEXT NOT NULL,
    "signature" TEXT,
    "granted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "abdm_consents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "abdm_data_transfers" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "facility_id" VARCHAR(50) NOT NULL,
    "consent_row_id" UUID NOT NULL,
    "abdm_transaction_id" VARCHAR(64) NOT NULL,
    "status" "abdm_transfer_status" NOT NULL,
    "date_from" TIMESTAMPTZ(6) NOT NULL,
    "date_to" TIMESTAMPTZ(6) NOT NULL,
    "data_push_url" VARCHAR(500) NOT NULL,
    "key_material" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "page_count" INTEGER,
    "entry_count" INTEGER,
    "error_code" VARCHAR(60),
    "error_message" VARCHAR(500),
    "transferred_at" TIMESTAMPTZ(6),
    "notify_transaction_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "abdm_data_transfers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "abdm_disclosures" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "transfer_id" UUID NOT NULL,
    "consent_row_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "encounter_id" UUID NOT NULL,
    "hi_type" VARCHAR(40) NOT NULL,
    "status" "abdm_disclosure_status" NOT NULL,
    "hiu_id" VARCHAR(80),
    "hiu_name" VARCHAR(200),
    "purpose_code" VARCHAR(40),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "abdm_disclosures_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "abdm_consents_org_id_patient_id_idx" ON "abdm_consents"("org_id", "patient_id");

-- CreateIndex
CREATE INDEX "abdm_consents_status_erase_at_idx" ON "abdm_consents"("status", "erase_at");

-- CreateIndex
CREATE UNIQUE INDEX "abdm_consents_facility_id_consent_id_key" ON "abdm_consents"("facility_id", "consent_id");

-- CreateIndex
CREATE INDEX "abdm_data_transfers_status_next_attempt_at_idx" ON "abdm_data_transfers"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "abdm_data_transfers_consent_row_id_idx" ON "abdm_data_transfers"("consent_row_id");

-- CreateIndex
CREATE INDEX "abdm_data_transfers_org_id_created_at_idx" ON "abdm_data_transfers"("org_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "abdm_data_transfers_facility_id_abdm_transaction_id_key" ON "abdm_data_transfers"("facility_id", "abdm_transaction_id");

-- CreateIndex
CREATE INDEX "abdm_disclosures_org_id_patient_id_created_at_idx" ON "abdm_disclosures"("org_id", "patient_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "abdm_disclosures_transfer_id_idx" ON "abdm_disclosures"("transfer_id");

-- CreateIndex
CREATE INDEX "abdm_disclosures_consent_row_id_idx" ON "abdm_disclosures"("consent_row_id");

-- CreateIndex
CREATE INDEX "abdm_disclosures_encounter_id_idx" ON "abdm_disclosures"("encounter_id");

-- AddForeignKey
ALTER TABLE "abdm_consents" ADD CONSTRAINT "abdm_consents_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_consents" ADD CONSTRAINT "abdm_consents_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_data_transfers" ADD CONSTRAINT "abdm_data_transfers_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_data_transfers" ADD CONSTRAINT "abdm_data_transfers_consent_row_id_fkey" FOREIGN KEY ("consent_row_id") REFERENCES "abdm_consents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_disclosures" ADD CONSTRAINT "abdm_disclosures_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_disclosures" ADD CONSTRAINT "abdm_disclosures_transfer_id_fkey" FOREIGN KEY ("transfer_id") REFERENCES "abdm_data_transfers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_disclosures" ADD CONSTRAINT "abdm_disclosures_consent_row_id_fkey" FOREIGN KEY ("consent_row_id") REFERENCES "abdm_consents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_disclosures" ADD CONSTRAINT "abdm_disclosures_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_disclosures" ADD CONSTRAINT "abdm_disclosures_encounter_id_fkey" FOREIGN KEY ("encounter_id") REFERENCES "encounters"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

