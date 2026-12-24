-- ABHA (ABDM M1): ABHA journeys at the desk, the enrolment consent record, verified ABHA links on patients with their
-- history, Scan & Share counters and the counter tokens issued to shared profiles.

-- CreateEnum
CREATE TYPE "AbhaFlowKind" AS ENUM ('create_aadhaar', 'login_aadhaar', 'login_abha_number', 'login_abha_address', 'find_mobile');

-- CreateEnum
CREATE TYPE "AbdmShareStatus" AS ENUM ('waiting', 'held', 'closed');

-- CreateTable
CREATE TABLE "abha_flows" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "kind" "AbhaFlowKind" NOT NULL,
    "step" VARCHAR(30) NOT NULL,
    "patient_id" UUID,
    "state" TEXT,
    "otp_sends" INTEGER NOT NULL DEFAULT 0,
    "resends" INTEGER NOT NULL DEFAULT 0,
    "last_otp_at" TIMESTAMPTZ(6),
    "abha_number" VARCHAR(17),
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "completed_at" TIMESTAMPTZ(6),
    "created_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "abha_flows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "abha_enrolment_consents" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "flow_id" UUID NOT NULL,
    "patient_id" UUID,
    "code" VARCHAR(40) NOT NULL,
    "terms_version" VARCHAR(10) NOT NULL,
    "language" VARCHAR(10) NOT NULL,
    "declarations" JSONB NOT NULL,
    "beneficiary_name" VARCHAR(120) NOT NULL,
    "worker_user_id" UUID,
    "worker_name" VARCHAR(120) NOT NULL,
    "agreed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "abha_enrolment_consents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "patient_abha_links" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "abha_number" VARCHAR(17) NOT NULL,
    "abha_address" VARCHAR(100),
    "addresses" VARCHAR(100)[],
    "kyc_verified" BOOLEAN,
    "source" VARCHAR(20) NOT NULL,
    "flow_id" UUID,
    "linked_by" UUID,
    "linked_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "unlinked_at" TIMESTAMPTZ(6),
    "unlinked_by" UUID,
    "unlink_reason" VARCHAR(240),

    CONSTRAINT "patient_abha_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "abdm_counters" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "counter_id" VARCHAR(20) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "abdm_counters_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "abdm_shares" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "counter_id" UUID NOT NULL,
    "callback_id" UUID NOT NULL,
    "patient_id" UUID,
    "abha_number" VARCHAR(17),
    "abha_address" VARCHAR(100) NOT NULL,
    "token_number" VARCHAR(10) NOT NULL,
    "outcome" VARCHAR(20) NOT NULL,
    "status" "AbdmShareStatus" NOT NULL,
    "held_reason" VARCHAR(400),
    "profile" TEXT,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "on_share_transaction_id" UUID,
    "closed_at" TIMESTAMPTZ(6),
    "closed_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "abdm_shares_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "abha_flows_org_id_created_at_idx" ON "abha_flows"("org_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "abha_flows_expires_at_idx" ON "abha_flows"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "abha_enrolment_consents_flow_id_key" ON "abha_enrolment_consents"("flow_id");

-- CreateIndex
CREATE INDEX "abha_enrolment_consents_org_id_patient_id_idx" ON "abha_enrolment_consents"("org_id", "patient_id");

-- CreateIndex
CREATE INDEX "patient_abha_links_org_id_patient_id_idx" ON "patient_abha_links"("org_id", "patient_id");

-- CreateIndex
CREATE UNIQUE INDEX "abdm_counters_branch_id_counter_id_key" ON "abdm_counters"("branch_id", "counter_id");

-- CreateIndex
CREATE UNIQUE INDEX "abdm_shares_callback_id_key" ON "abdm_shares"("callback_id");

-- CreateIndex
CREATE INDEX "abdm_shares_org_id_branch_id_status_created_at_idx" ON "abdm_shares"("org_id", "branch_id", "status", "created_at" DESC);

-- CreateIndex
CREATE INDEX "abdm_shares_counter_id_patient_id_status_idx" ON "abdm_shares"("counter_id", "patient_id", "status");

-- AddForeignKey
ALTER TABLE "abha_flows" ADD CONSTRAINT "abha_flows_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abha_flows" ADD CONSTRAINT "abha_flows_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abha_flows" ADD CONSTRAINT "abha_flows_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abha_enrolment_consents" ADD CONSTRAINT "abha_enrolment_consents_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abha_enrolment_consents" ADD CONSTRAINT "abha_enrolment_consents_flow_id_fkey" FOREIGN KEY ("flow_id") REFERENCES "abha_flows"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abha_enrolment_consents" ADD CONSTRAINT "abha_enrolment_consents_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abha_enrolment_consents" ADD CONSTRAINT "abha_enrolment_consents_worker_user_id_fkey" FOREIGN KEY ("worker_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_abha_links" ADD CONSTRAINT "patient_abha_links_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_abha_links" ADD CONSTRAINT "patient_abha_links_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_abha_links" ADD CONSTRAINT "patient_abha_links_linked_by_fkey" FOREIGN KEY ("linked_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_abha_links" ADD CONSTRAINT "patient_abha_links_unlinked_by_fkey" FOREIGN KEY ("unlinked_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_counters" ADD CONSTRAINT "abdm_counters_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_counters" ADD CONSTRAINT "abdm_counters_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_counters" ADD CONSTRAINT "abdm_counters_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_shares" ADD CONSTRAINT "abdm_shares_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_shares" ADD CONSTRAINT "abdm_shares_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_shares" ADD CONSTRAINT "abdm_shares_counter_id_fkey" FOREIGN KEY ("counter_id") REFERENCES "abdm_counters"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_shares" ADD CONSTRAINT "abdm_shares_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "abdm_shares" ADD CONSTRAINT "abdm_shares_closed_by_fkey" FOREIGN KEY ("closed_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- One active ABHA per patient, and one patient per active ABHA number within an organisation
-- (NHA test case TAGGING_UNIQUEPATIENTID_UNIQUEABHANUMBER). Unlinked rows stay as history.
CREATE UNIQUE INDEX "patient_abha_links_one_active_per_patient" ON "patient_abha_links" ("patient_id") WHERE "unlinked_at" IS NULL;
CREATE UNIQUE INDEX "patient_abha_links_one_patient_per_abha" ON "patient_abha_links" ("org_id", "abha_number") WHERE "unlinked_at" IS NULL;
ALTER TABLE "patient_abha_links" ADD CONSTRAINT "patient_abha_links_number_format" CHECK ("abha_number" ~ '^[0-9]{2}-[0-9]{4}-[0-9]{4}-[0-9]{4}$');
ALTER TABLE "patient_abha_links" ADD CONSTRAINT "patient_abha_links_unlink_complete" CHECK (("unlinked_at" IS NULL) = ("unlink_reason" IS NULL));

-- A patient holds at most one open entry per counter queue: a repeat scan reuses it (SHARE_PATIENT_PROFILE_702 step 3).
CREATE UNIQUE INDEX "abdm_shares_one_open_per_counter" ON "abdm_shares" ("counter_id", "patient_id") WHERE "status" <> 'closed' AND "patient_id" IS NOT NULL;
ALTER TABLE "abdm_shares" ADD CONSTRAINT "abdm_shares_closed_complete" CHECK (("status" = 'closed') = ("closed_at" IS NOT NULL));
ALTER TABLE "abdm_shares" ADD CONSTRAINT "abdm_shares_held_reason" CHECK ("status" <> 'held' OR "held_reason" IS NOT NULL);

ALTER TABLE "abdm_counters" ADD CONSTRAINT "abdm_counters_counter_id_format" CHECK ("counter_id" ~ '^[A-Za-z0-9]{1,20}$');
ALTER TABLE "abha_flows" ADD CONSTRAINT "abha_flows_counts" CHECK ("otp_sends" >= 0 AND "resends" >= 0 AND "resends" <= 2);

-- Foreign keys looked up from the patient side.
CREATE INDEX "abha_flows_patient_id_idx" ON "abha_flows" ("patient_id");
CREATE INDEX "abdm_shares_patient_id_idx" ON "abdm_shares" ("patient_id");
CREATE INDEX "abdm_counters_org_id_idx" ON "abdm_counters" ("org_id");
