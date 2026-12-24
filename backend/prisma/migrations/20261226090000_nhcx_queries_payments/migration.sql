-- NHCX insurer queries (and the clinic's answers) and payment notices, as received through the exchange.
-- CreateEnum
CREATE TYPE "nhcx_communication_status" AS ENUM ('open', 'sent', 'failed');

-- CreateTable
CREATE TABLE "nhcx_communications" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "claim_id" UUID,
    "message_id" UUID NOT NULL,
    "sender_code" VARCHAR(80) NOT NULL,
    "correlation_id" VARCHAR(64) NOT NULL,
    "workflow_id" VARCHAR(40),
    "question" VARCHAR(2000) NOT NULL,
    "request" TEXT NOT NULL,
    "status" "nhcx_communication_status" NOT NULL DEFAULT 'open',
    "reply" VARCHAR(2000),
    "reply_document_ids" UUID[] DEFAULT ARRAY[]::UUID[],
    "replied_by" UUID,
    "replied_at" TIMESTAMPTZ(6),
    "reply_message_id" UUID,
    "error_message" VARCHAR(500),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "nhcx_communications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nhcx_payment_notices" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "claim_id" UUID,
    "message_id" UUID NOT NULL,
    "sender_code" VARCHAR(80) NOT NULL,
    "correlation_id" VARCHAR(64) NOT NULL,
    "workflow_id" VARCHAR(40),
    "stage" VARCHAR(20),
    "claim_number" VARCHAR(80),
    "notice_amount" DECIMAL(12,2),
    "payment_amount" DECIMAL(12,2),
    "payment_date" DATE,
    "utr" VARCHAR(80),
    "deductions" JSONB NOT NULL DEFAULT '[]',
    "outcome" VARCHAR(20) NOT NULL,
    "note" VARCHAR(500),
    "ack_message_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "nhcx_payment_notices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "nhcx_communications_message_id_key" ON "nhcx_communications"("message_id");

-- CreateIndex
CREATE INDEX "nhcx_communications_org_id_status_idx" ON "nhcx_communications"("org_id", "status");

-- CreateIndex
CREATE INDEX "nhcx_communications_claim_id_idx" ON "nhcx_communications"("claim_id");

-- CreateIndex
CREATE UNIQUE INDEX "nhcx_payment_notices_message_id_key" ON "nhcx_payment_notices"("message_id");

-- CreateIndex
CREATE INDEX "nhcx_payment_notices_org_id_created_at_idx" ON "nhcx_payment_notices"("org_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "nhcx_payment_notices_claim_id_idx" ON "nhcx_payment_notices"("claim_id");

-- AddForeignKey
ALTER TABLE "nhcx_communications" ADD CONSTRAINT "nhcx_communications_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nhcx_communications" ADD CONSTRAINT "nhcx_communications_claim_id_fkey" FOREIGN KEY ("claim_id") REFERENCES "insurance_claims"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nhcx_payment_notices" ADD CONSTRAINT "nhcx_payment_notices_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nhcx_payment_notices" ADD CONSTRAINT "nhcx_payment_notices_claim_id_fkey" FOREIGN KEY ("claim_id") REFERENCES "insurance_claims"("id") ON DELETE SET NULL ON UPDATE CASCADE;

