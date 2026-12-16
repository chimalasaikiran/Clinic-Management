-- CreateEnum
CREATE TYPE "policy_verification" AS ENUM ('pending', 'verified');

-- CreateEnum
CREATE TYPE "claim_status" AS ENUM ('draft', 'submitted', 'query', 'approved', 'rejected', 'settled');

-- AlterTable
ALTER TABLE "insurance_agreements" ADD COLUMN     "ended_at" TIMESTAMPTZ(6),
ADD COLUMN     "ended_by" UUID;

-- CreateTable
CREATE TABLE "patient_insurance_policies" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "insurer_id" UUID NOT NULL,
    "tpa_id" UUID,
    "policy_number" VARCHAR(60) NOT NULL,
    "member_id" VARCHAR(60),
    "holder_name" VARCHAR(120) NOT NULL,
    "relationship" VARCHAR(30) NOT NULL,
    "start_date" DATE NOT NULL,
    "expiry_date" DATE NOT NULL,
    "sum_insured" DECIMAL(12,2) NOT NULL,
    "available_cover" DECIMAL(12,2),
    "policy_type" VARCHAR(40) NOT NULL,
    "cashless" BOOLEAN NOT NULL DEFAULT false,
    "reimbursement" BOOLEAN NOT NULL DEFAULT false,
    "verification" "policy_verification" NOT NULL DEFAULT 'pending',
    "verified_by" UUID,
    "verified_at" TIMESTAMPTZ(6),
    "archived_at" TIMESTAMPTZ(6),
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID NOT NULL,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "patient_insurance_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "insurance_policy_documents" (
    "id" UUID NOT NULL,
    "policy_id" UUID NOT NULL,
    "kind" VARCHAR(30) NOT NULL,
    "file_name" VARCHAR(200) NOT NULL,
    "mime_type" VARCHAR(40) NOT NULL,
    "size" INTEGER NOT NULL,
    "data" BYTEA NOT NULL,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "insurance_policy_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "insurance_claims" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "reference" VARCHAR(20) NOT NULL,
    "patient_id" UUID NOT NULL,
    "policy_id" UUID NOT NULL,
    "agreement_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "insurer_id" UUID NOT NULL,
    "tpa_id" UUID,
    "branch_id" UUID NOT NULL,
    "practitioner_id" UUID,
    "policy_number" VARCHAR(60) NOT NULL,
    "method" VARCHAR(20) NOT NULL,
    "treatment" VARCHAR(1000) NOT NULL,
    "status" "claim_status" NOT NULL DEFAULT 'draft',
    "invoice_amount" DECIMAL(12,2) NOT NULL,
    "requested_amount" DECIMAL(12,2) NOT NULL,
    "approved_amount" DECIMAL(12,2),
    "patient_responsibility" DECIMAL(12,2),
    "settled_amount" DECIMAL(12,2),
    "submitted_on" DATE,
    "decided_on" DATE,
    "settled_on" DATE,
    "insurer_reference" VARCHAR(80),
    "tpa_reference" VARCHAR(80),
    "settlement_reference" VARCHAR(80),
    "rejection_reason" VARCHAR(1000),
    "query_details" VARCHAR(1000),
    "staff_notes" VARCHAR(2000) NOT NULL DEFAULT '',
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID NOT NULL,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "insurance_claims_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "insurance_claim_documents" (
    "id" UUID NOT NULL,
    "claim_id" UUID NOT NULL,
    "kind" VARCHAR(30) NOT NULL,
    "file_name" VARCHAR(200) NOT NULL,
    "mime_type" VARCHAR(40) NOT NULL,
    "size" INTEGER NOT NULL,
    "data" BYTEA NOT NULL,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "insurance_claim_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "insurance_claim_status_history" (
    "id" UUID NOT NULL,
    "claim_id" UUID NOT NULL,
    "from_status" "claim_status",
    "to_status" "claim_status" NOT NULL,
    "remarks" VARCHAR(1000) NOT NULL DEFAULT '',
    "changed_by" UUID NOT NULL,
    "changed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "insurance_claim_status_history_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "patient_insurance_policies_org_id_patient_id_idx" ON "patient_insurance_policies"("org_id", "patient_id");

-- CreateIndex
CREATE UNIQUE INDEX "patient_insurance_policies_patient_id_insurer_id_policy_num_key" ON "patient_insurance_policies"("patient_id", "insurer_id", "policy_number");

-- CreateIndex
CREATE INDEX "insurance_policy_documents_policy_id_idx" ON "insurance_policy_documents"("policy_id");

-- CreateIndex
CREATE INDEX "insurance_claims_org_id_status_idx" ON "insurance_claims"("org_id", "status");

-- CreateIndex
CREATE INDEX "insurance_claims_org_id_created_at_idx" ON "insurance_claims"("org_id", "created_at");

-- CreateIndex
CREATE INDEX "insurance_claims_org_id_insurer_id_idx" ON "insurance_claims"("org_id", "insurer_id");

-- CreateIndex
CREATE INDEX "insurance_claims_org_id_branch_id_idx" ON "insurance_claims"("org_id", "branch_id");

-- CreateIndex
CREATE INDEX "insurance_claims_patient_id_idx" ON "insurance_claims"("patient_id");

-- CreateIndex
CREATE INDEX "insurance_claims_policy_id_idx" ON "insurance_claims"("policy_id");

-- CreateIndex
CREATE INDEX "insurance_claims_invoice_id_idx" ON "insurance_claims"("invoice_id");

-- CreateIndex
CREATE UNIQUE INDEX "insurance_claims_org_id_reference_key" ON "insurance_claims"("org_id", "reference");

-- CreateIndex
CREATE INDEX "insurance_claim_documents_claim_id_idx" ON "insurance_claim_documents"("claim_id");

-- CreateIndex
CREATE INDEX "insurance_claim_status_history_claim_id_changed_at_idx" ON "insurance_claim_status_history"("claim_id", "changed_at");

-- AddForeignKey
ALTER TABLE "insurance_agreements" ADD CONSTRAINT "insurance_agreements_ended_by_fkey" FOREIGN KEY ("ended_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_insurance_policies" ADD CONSTRAINT "patient_insurance_policies_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_insurance_policies" ADD CONSTRAINT "patient_insurance_policies_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_insurance_policies" ADD CONSTRAINT "patient_insurance_policies_insurer_id_fkey" FOREIGN KEY ("insurer_id") REFERENCES "insurance_partners"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_insurance_policies" ADD CONSTRAINT "patient_insurance_policies_tpa_id_fkey" FOREIGN KEY ("tpa_id") REFERENCES "insurance_partners"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_insurance_policies" ADD CONSTRAINT "patient_insurance_policies_verified_by_fkey" FOREIGN KEY ("verified_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_insurance_policies" ADD CONSTRAINT "patient_insurance_policies_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_insurance_policies" ADD CONSTRAINT "patient_insurance_policies_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insurance_policy_documents" ADD CONSTRAINT "insurance_policy_documents_policy_id_fkey" FOREIGN KEY ("policy_id") REFERENCES "patient_insurance_policies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insurance_policy_documents" ADD CONSTRAINT "insurance_policy_documents_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insurance_claims" ADD CONSTRAINT "insurance_claims_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insurance_claims" ADD CONSTRAINT "insurance_claims_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insurance_claims" ADD CONSTRAINT "insurance_claims_policy_id_fkey" FOREIGN KEY ("policy_id") REFERENCES "patient_insurance_policies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insurance_claims" ADD CONSTRAINT "insurance_claims_agreement_id_fkey" FOREIGN KEY ("agreement_id") REFERENCES "insurance_agreements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insurance_claims" ADD CONSTRAINT "insurance_claims_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insurance_claims" ADD CONSTRAINT "insurance_claims_insurer_id_fkey" FOREIGN KEY ("insurer_id") REFERENCES "insurance_partners"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insurance_claims" ADD CONSTRAINT "insurance_claims_tpa_id_fkey" FOREIGN KEY ("tpa_id") REFERENCES "insurance_partners"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insurance_claims" ADD CONSTRAINT "insurance_claims_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insurance_claims" ADD CONSTRAINT "insurance_claims_practitioner_id_fkey" FOREIGN KEY ("practitioner_id") REFERENCES "practitioners"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insurance_claims" ADD CONSTRAINT "insurance_claims_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insurance_claims" ADD CONSTRAINT "insurance_claims_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insurance_claim_documents" ADD CONSTRAINT "insurance_claim_documents_claim_id_fkey" FOREIGN KEY ("claim_id") REFERENCES "insurance_claims"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insurance_claim_documents" ADD CONSTRAINT "insurance_claim_documents_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insurance_claim_status_history" ADD CONSTRAINT "insurance_claim_status_history_claim_id_fkey" FOREIGN KEY ("claim_id") REFERENCES "insurance_claims"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insurance_claim_status_history" ADD CONSTRAINT "insurance_claim_status_history_changed_by_fkey" FOREIGN KEY ("changed_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ─── Existing data ─────────────────────────────────────────────────────────

-- Agreements ended before the date was recorded: their last change was the ending. Who ended them is in the audit log.
UPDATE "insurance_agreements" SET "ended_at" = "updated_at" WHERE "status" = 'ended';

-- New permissions. Owner-level (system) roles hold every permission; other roles are given them in Role Management.
INSERT INTO "role_permissions" ("role_id", "permission")
SELECT r."id", p."permission" FROM "roles" r
CROSS JOIN (VALUES ('insurance.view'), ('insurance.policies'), ('insurance.claims'), ('insurance.process')) AS p("permission")
WHERE r."is_system" = true
ON CONFLICT DO NOTHING;

-- ─── Rules the application also checks, kept here so no other writer can break them ─

ALTER TABLE "insurance_agreements" ADD CONSTRAINT "insurance_agreements_ended" CHECK (("status" = 'ended') = ("ended_at" IS NOT NULL));
ALTER TABLE "patient_insurance_policies" ADD CONSTRAINT "patient_insurance_policies_dates" CHECK ("expiry_date" >= "start_date");
ALTER TABLE "patient_insurance_policies" ADD CONSTRAINT "patient_insurance_policies_amounts" CHECK ("sum_insured" > 0 AND ("available_cover" IS NULL OR "available_cover" BETWEEN 0 AND "sum_insured"));
ALTER TABLE "insurance_policy_documents" ADD CONSTRAINT "insurance_policy_documents_size" CHECK ("size" > 0 AND "size" <= 10485760);
ALTER TABLE "insurance_claim_documents" ADD CONSTRAINT "insurance_claim_documents_size" CHECK ("size" > 0 AND "size" <= 10485760);
ALTER TABLE "insurance_claims" ADD CONSTRAINT "insurance_claims_amounts" CHECK (
  "requested_amount" > 0 AND "requested_amount" <= "invoice_amount"
  AND ("approved_amount" IS NULL OR ("approved_amount" > 0 AND "approved_amount" <= "requested_amount"))
  AND ("patient_responsibility" IS NULL OR "patient_responsibility" BETWEEN 0 AND "invoice_amount")
  AND ("settled_amount" IS NULL OR ("settled_amount" > 0 AND "settled_amount" <= "approved_amount")));
ALTER TABLE "insurance_claims" ADD CONSTRAINT "insurance_claims_progress" CHECK (
  ("status" = 'draft' OR "submitted_on" IS NOT NULL)
  AND ("status" NOT IN ('approved', 'rejected', 'settled') OR "decided_on" IS NOT NULL)
  AND ("status" NOT IN ('approved', 'settled') OR "approved_amount" IS NOT NULL)
  AND ("status" <> 'rejected' OR "rejection_reason" IS NOT NULL)
  AND (("status" = 'settled') = ("settled_on" IS NOT NULL AND "settled_amount" IS NOT NULL AND "settlement_reference" IS NOT NULL)));
-- An invoice has one live claim at a time; after a rejection it can be claimed again.
CREATE UNIQUE INDEX "insurance_claims_one_open" ON "insurance_claims" ("invoice_id") WHERE "status" <> 'rejected';
