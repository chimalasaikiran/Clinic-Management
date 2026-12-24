-- A patient can verify their own ABHA in the patient app. Such a journey is started by a patient account, not a
-- staff member: exactly one of the two is recorded.
ALTER TABLE "abha_flows" ADD COLUMN "patient_account_id" UUID;

ALTER TABLE "abha_flows" ADD CONSTRAINT "abha_flows_patient_account_id_fkey" FOREIGN KEY ("patient_account_id") REFERENCES "patient_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "abha_flows" ADD CONSTRAINT "abha_flows_one_starter" CHECK (("created_by" IS NULL) <> ("patient_account_id" IS NULL));

CREATE INDEX "abha_flows_patient_account_id_idx" ON "abha_flows" ("patient_account_id");
