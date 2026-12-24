-- ABDM M3: the clinic as Health Information User. Consent requests made by doctors, the consent artefacts the
-- patient grants per facility, and the records received under them, kept sealed until the consent's erase date.

-- CreateEnum
CREATE TYPE "abdm_consent_request_status" AS ENUM ('requested', 'awaiting_patient', 'granted', 'denied', 'revoked', 'expired', 'failed');

-- CreateEnum
CREATE TYPE "abdm_artefact_status" AS ENUM ('fetching', 'granted', 'revoked', 'expired', 'failed');

-- CreateEnum
CREATE TYPE "abdm_data_request_status" AS ENUM ('none', 'requested', 'receiving', 'received', 'failed');

-- CreateTable
CREATE TABLE "abdm_consent_requests" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "facility_id" VARCHAR(50) NOT NULL,
    "patient_id" UUID NOT NULL,
    "abha_address" VARCHAR(100) NOT NULL,
    "requested_by" UUID NOT NULL,
    "requester_name" VARCHAR(120) NOT NULL,
    "requester_reg_no" VARCHAR(60) NOT NULL,
    "purpose_code" VARCHAR(10) NOT NULL,
    "hi_types" VARCHAR(40)[],
    "date_from" TIMESTAMPTZ(6) NOT NULL,
    "date_to" TIMESTAMPTZ(6) NOT NULL,
    "erase_at" TIMESTAMPTZ(6) NOT NULL,
    "status" "abdm_consent_request_status" NOT NULL DEFAULT 'requested',
    "transaction_id" UUID,
    "status_transaction_id" UUID,
    "consent_request_id" VARCHAR(64),
    "error_code" VARCHAR(60),
    "error_message" VARCHAR(500),
    "decided_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "abdm_consent_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "abdm_consent_artefacts" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "request_row_id" UUID NOT NULL,
    "facility_id" VARCHAR(50) NOT NULL,
    "consent_id" VARCHAR(64) NOT NULL,
    "status" "abdm_artefact_status" NOT NULL DEFAULT 'fetching',
    "hip_id" VARCHAR(80),
    "hip_name" VARCHAR(200),
    "hi_types" VARCHAR(40)[],
    "care_contexts" VARCHAR(200)[],
    "date_from" TIMESTAMPTZ(6),
    "date_to" TIMESTAMPTZ(6),
    "erase_at" TIMESTAMPTZ(6),
    "detail" TEXT,
    "signature" TEXT,
    "fetch_transaction_id" UUID,
    "data_status" "abdm_data_request_status" NOT NULL DEFAULT 'none',
    "data_transaction_id" UUID,
    "abdm_transaction_id" VARCHAR(64),
    "key_material" TEXT,
    "push_token_hash" VARCHAR(64),
    "page_count" INTEGER,
    "pages_received" INTEGER[],
    "data_requested_at" TIMESTAMPTZ(6),
    "received_at" TIMESTAMPTZ(6),
    "notify_transaction_id" UUID,
    "ended_at" TIMESTAMPTZ(6),
    "error_code" VARCHAR(60),
    "error_message" VARCHAR(500),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "abdm_consent_artefacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "abdm_received_records" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "artefact_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "care_context_reference" VARCHAR(200) NOT NULL,
    "hi_type" VARCHAR(40),
    "title" VARCHAR(200),
    "record_date" TIMESTAMPTZ(6),
    "content_hash" VARCHAR(64) NOT NULL,
    "content" TEXT NOT NULL,
    "checksum_ok" BOOLEAN,
    "received_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "erase_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "abdm_received_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "abdm_consent_requests_org_id_patient_id_created_at_idx" ON "abdm_consent_requests"("org_id", "patient_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "abdm_consent_requests_transaction_id_idx" ON "abdm_consent_requests"("transaction_id");

-- CreateIndex
CREATE INDEX "abdm_consent_requests_status_transaction_id_idx" ON "abdm_consent_requests"("status_transaction_id");

-- CreateIndex
CREATE INDEX "abdm_consent_requests_status_idx" ON "abdm_consent_requests"("status");

-- CreateIndex
CREATE UNIQUE INDEX "abdm_consent_requests_facility_id_consent_request_id_key" ON "abdm_consent_requests"("facility_id", "consent_request_id");

-- CreateIndex
CREATE UNIQUE INDEX "abdm_consent_artefacts_push_token_hash_key" ON "abdm_consent_artefacts"("push_token_hash");

-- CreateIndex
CREATE INDEX "abdm_consent_artefacts_request_row_id_idx" ON "abdm_consent_artefacts"("request_row_id");

-- CreateIndex
CREATE INDEX "abdm_consent_artefacts_fetch_transaction_id_idx" ON "abdm_consent_artefacts"("fetch_transaction_id");

-- CreateIndex
CREATE INDEX "abdm_consent_artefacts_data_transaction_id_idx" ON "abdm_consent_artefacts"("data_transaction_id");

-- CreateIndex
CREATE INDEX "abdm_consent_artefacts_status_erase_at_idx" ON "abdm_consent_artefacts"("status", "erase_at");

-- CreateIndex
CREATE INDEX "abdm_consent_artefacts_data_status_data_requested_at_idx" ON "abdm_consent_artefacts"("data_status", "data_requested_at");

-- CreateIndex
CREATE UNIQUE INDEX "abdm_consent_artefacts_facility_id_consent_id_key" ON "abdm_consent_artefacts"("facility_id", "consent_id");

-- CreateIndex
CREATE INDEX "abdm_received_records_org_id_patient_id_received_at_idx" ON "abdm_received_records"("org_id", "patient_id", "received_at" DESC);

-- CreateIndex
CREATE INDEX "abdm_received_records_erase_at_idx" ON "abdm_received_records"("erase_at");

-- CreateIndex
CREATE UNIQUE INDEX "abdm_received_records_artefact_id_content_hash_key" ON "abdm_received_records"("artefact_id", "content_hash");

-- AddForeignKey
ALTER TABLE "abdm_consent_requests" ADD CONSTRAINT "abdm_consent_requests_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_consent_requests" ADD CONSTRAINT "abdm_consent_requests_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_consent_requests" ADD CONSTRAINT "abdm_consent_requests_requested_by_fkey" FOREIGN KEY ("requested_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_consent_artefacts" ADD CONSTRAINT "abdm_consent_artefacts_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_consent_artefacts" ADD CONSTRAINT "abdm_consent_artefacts_request_row_id_fkey" FOREIGN KEY ("request_row_id") REFERENCES "abdm_consent_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_received_records" ADD CONSTRAINT "abdm_received_records_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_received_records" ADD CONSTRAINT "abdm_received_records_artefact_id_fkey" FOREIGN KEY ("artefact_id") REFERENCES "abdm_consent_artefacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_received_records" ADD CONSTRAINT "abdm_received_records_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

