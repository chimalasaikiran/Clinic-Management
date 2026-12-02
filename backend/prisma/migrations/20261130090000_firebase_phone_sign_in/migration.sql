-- Firebase Authentication now sends and checks phone codes, so the API no longer stores any.

CREATE TABLE "patient_registration_tickets" (
    "id" UUID NOT NULL,
    "mobile" VARCHAR(10) NOT NULL,
    "ticket_hash" CHAR(64) NOT NULL,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "patient_registration_tickets_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "patient_registration_tickets_ticket_hash_key" ON "patient_registration_tickets"("ticket_hash");
CREATE INDEX "patient_registration_tickets_expires_at_idx" ON "patient_registration_tickets"("expires_at");

-- Holds only short-lived codes and registration tickets. Anyone mid-way through signing up verifies their number again.
DROP TABLE "patient_otps";

-- Unfinished staff sign-ins last minutes and cannot be completed without a code, so they are cleared.
DELETE FROM "staff_app_challenges";
ALTER TABLE "staff_app_challenges" DROP COLUMN "code_hash", DROP COLUMN "attempts";
