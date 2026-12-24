-- CreateEnum
CREATE TYPE "online_payment_status" AS ENUM ('pending', 'paid', 'failed', 'cancelled');

-- CreateEnum
CREATE TYPE "online_refund_state" AS ENUM ('none', 'partial', 'full');

-- CreateEnum
CREATE TYPE "online_refund_status" AS ENUM ('requested', 'pending', 'processed', 'failed');

-- DropForeignKey
ALTER TABLE "payment_allocations" DROP CONSTRAINT "payment_allocations_created_by_fkey";

-- DropForeignKey
ALTER TABLE "payments" DROP CONSTRAINT "payments_recorded_by_fkey";

-- DropForeignKey
ALTER TABLE "refunds" DROP CONSTRAINT "refunds_requested_by_fkey";

-- AlterTable
ALTER TABLE "payment_allocations" ALTER COLUMN "created_by" DROP NOT NULL;

-- AlterTable
ALTER TABLE "payments" ALTER COLUMN "recorded_by" DROP NOT NULL;

-- AlterTable
ALTER TABLE "refunds" ALTER COLUMN "requested_by" DROP NOT NULL;

-- CreateTable
CREATE TABLE "payment_gateways" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "key_id" VARCHAR(60),
    "secret" TEXT,
    "status" "channel_status" NOT NULL DEFAULT 'not_connected',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "webhook_token" VARCHAR(64) NOT NULL,
    "webhook_seen_at" TIMESTAMPTZ(6),
    "verified_at" TIMESTAMPTZ(6),
    "last_error" VARCHAR(500),
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "payment_gateways_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "online_payments" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "reference" VARCHAR(20) NOT NULL,
    "patient_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "appointment_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "live" BOOLEAN NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "tax" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "currency" CHAR(3) NOT NULL DEFAULT 'INR',
    "status" "online_payment_status" NOT NULL DEFAULT 'pending',
    "razorpay_order_id" VARCHAR(40),
    "razorpay_payment_id" VARCHAR(40),
    "method" VARCHAR(20),
    "method_detail" VARCHAR(80),
    "error_code" VARCHAR(60),
    "error_message" VARCHAR(300),
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "paid_at" TIMESTAMPTZ(6),
    "refunded_amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "refund_state" "online_refund_state" NOT NULL DEFAULT 'none',
    "payment_id" UUID,
    "next_check_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "online_payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "online_payment_events" (
    "id" UUID NOT NULL,
    "online_payment_id" UUID NOT NULL,
    "action" VARCHAR(40) NOT NULL,
    "source" VARCHAR(20) NOT NULL,
    "note" VARCHAR(500) NOT NULL DEFAULT '',
    "actor_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "online_payment_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "online_refunds" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "online_payment_id" UUID NOT NULL,
    "refund_id" UUID NOT NULL,
    "razorpay_refund_id" VARCHAR(40),
    "amount" DECIMAL(12,2) NOT NULL,
    "status" "online_refund_status" NOT NULL DEFAULT 'requested',
    "error_message" VARCHAR(300),
    "requested_by" UUID,
    "next_check_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "online_refunds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "razorpay_webhook_events" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "event_id" VARCHAR(80) NOT NULL,
    "type" VARCHAR(60) NOT NULL,
    "subject" VARCHAR(40),
    "received_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(6),

    CONSTRAINT "razorpay_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "payment_gateways_org_id_key" ON "payment_gateways"("org_id");

-- CreateIndex
CREATE UNIQUE INDEX "payment_gateways_webhook_token_key" ON "payment_gateways"("webhook_token");

-- CreateIndex
CREATE UNIQUE INDEX "online_payments_appointment_id_key" ON "online_payments"("appointment_id");

-- CreateIndex
CREATE UNIQUE INDEX "online_payments_razorpay_order_id_key" ON "online_payments"("razorpay_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "online_payments_razorpay_payment_id_key" ON "online_payments"("razorpay_payment_id");

-- CreateIndex
CREATE UNIQUE INDEX "online_payments_payment_id_key" ON "online_payments"("payment_id");

-- CreateIndex
CREATE INDEX "online_payments_org_id_created_at_idx" ON "online_payments"("org_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "online_payments_org_id_status_created_at_idx" ON "online_payments"("org_id", "status", "created_at" DESC);

-- CreateIndex
CREATE INDEX "online_payments_patient_id_idx" ON "online_payments"("patient_id");

-- CreateIndex
CREATE INDEX "online_payments_account_id_idx" ON "online_payments"("account_id");

-- CreateIndex
CREATE INDEX "online_payments_branch_id_idx" ON "online_payments"("branch_id");

-- CreateIndex
CREATE INDEX "online_payments_next_check_at_idx" ON "online_payments"("next_check_at");

-- CreateIndex
CREATE UNIQUE INDEX "online_payments_org_id_reference_key" ON "online_payments"("org_id", "reference");

-- CreateIndex
CREATE INDEX "online_payment_events_online_payment_id_created_at_idx" ON "online_payment_events"("online_payment_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "online_refunds_refund_id_key" ON "online_refunds"("refund_id");

-- CreateIndex
CREATE UNIQUE INDEX "online_refunds_razorpay_refund_id_key" ON "online_refunds"("razorpay_refund_id");

-- CreateIndex
CREATE INDEX "online_refunds_online_payment_id_idx" ON "online_refunds"("online_payment_id");

-- CreateIndex
CREATE INDEX "online_refunds_org_id_status_idx" ON "online_refunds"("org_id", "status");

-- CreateIndex
CREATE INDEX "online_refunds_next_check_at_idx" ON "online_refunds"("next_check_at");

-- CreateIndex
CREATE UNIQUE INDEX "razorpay_webhook_events_org_id_event_id_key" ON "razorpay_webhook_events"("org_id", "event_id");

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_recorded_by_fkey" FOREIGN KEY ("recorded_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_allocations" ADD CONSTRAINT "payment_allocations_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_requested_by_fkey" FOREIGN KEY ("requested_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_gateways" ADD CONSTRAINT "payment_gateways_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_gateways" ADD CONSTRAINT "payment_gateways_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "online_payments" ADD CONSTRAINT "online_payments_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "online_payments" ADD CONSTRAINT "online_payments_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "online_payments" ADD CONSTRAINT "online_payments_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "patient_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "online_payments" ADD CONSTRAINT "online_payments_appointment_id_fkey" FOREIGN KEY ("appointment_id") REFERENCES "appointments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "online_payments" ADD CONSTRAINT "online_payments_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "online_payments" ADD CONSTRAINT "online_payments_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "online_payment_events" ADD CONSTRAINT "online_payment_events_online_payment_id_fkey" FOREIGN KEY ("online_payment_id") REFERENCES "online_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "online_payment_events" ADD CONSTRAINT "online_payment_events_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "online_refunds" ADD CONSTRAINT "online_refunds_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "online_refunds" ADD CONSTRAINT "online_refunds_online_payment_id_fkey" FOREIGN KEY ("online_payment_id") REFERENCES "online_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "online_refunds" ADD CONSTRAINT "online_refunds_refund_id_fkey" FOREIGN KEY ("refund_id") REFERENCES "refunds"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "online_refunds" ADD CONSTRAINT "online_refunds_requested_by_fkey" FOREIGN KEY ("requested_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "razorpay_webhook_events" ADD CONSTRAINT "razorpay_webhook_events_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Amounts can never be negative, over-refunded, or paid without the payment that settled them
ALTER TABLE "online_payments" ADD CONSTRAINT "online_payments_amounts_check"
  CHECK ("amount" > 0 AND "tax" >= 0 AND "tax" <= "amount" AND "refunded_amount" >= 0 AND "refunded_amount" <= "amount");
ALTER TABLE "online_payments" ADD CONSTRAINT "online_payments_paid_check"
  CHECK ("status" <> 'paid' OR ("razorpay_payment_id" IS NOT NULL AND "paid_at" IS NOT NULL));
ALTER TABLE "online_refunds" ADD CONSTRAINT "online_refunds_amount_check" CHECK ("amount" > 0);

-- Every appointment change names who made it, except the two this server makes itself when a payment falls through
ALTER TABLE "appointment_events" DROP CONSTRAINT "appointment_events_one_actor";
ALTER TABLE "appointment_events" ADD CONSTRAINT "appointment_events_one_actor"
  CHECK (num_nonnulls("actor_user_id", "actor_account_id") = CASE WHEN "action" IN ('payment_expired', 'order_failed') THEN 0 ELSE 1 END);
