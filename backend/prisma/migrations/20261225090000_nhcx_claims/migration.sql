-- NHCX claims: where eligibility, pre-auth and claims stand with the insurer, and status changes made by the
-- insurer's answer (no staff member).
-- CreateEnum
CREATE TYPE "nhcx_step_status" AS ENUM ('sent', 'acknowledged', 'query', 'approved', 'rejected', 'answered', 'failed');

-- AlterTable
ALTER TABLE "patient_insurance_policies" ADD COLUMN     "nhcx_balance" DECIMAL(12,2),
ADD COLUMN     "nhcx_checked_at" TIMESTAMPTZ(6),
ADD COLUMN     "nhcx_eligibility" "nhcx_step_status",
ADD COLUMN     "nhcx_eligibility_note" VARCHAR(1000),
ADD COLUMN     "nhcx_inforce" BOOLEAN;

-- AlterTable
ALTER TABLE "insurance_claims" ADD COLUMN     "nhcx_claim" "nhcx_step_status",
ADD COLUMN     "nhcx_claim_note" VARCHAR(1000),
ADD COLUMN     "nhcx_preauth" "nhcx_step_status",
ADD COLUMN     "nhcx_preauth_amount" DECIMAL(12,2),
ADD COLUMN     "nhcx_preauth_note" VARCHAR(1000),
ADD COLUMN     "nhcx_preauth_ref" VARCHAR(80);

-- AlterTable
ALTER TABLE "insurance_claim_status_history" ALTER COLUMN "changed_by" DROP NOT NULL;

