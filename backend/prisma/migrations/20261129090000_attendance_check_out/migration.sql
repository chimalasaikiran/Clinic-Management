-- Staff check in and out from the app. checked_in_at is set only by a self check-in, which tells it apart from
-- a record an administrator entered. Existing records keep a null check-out.
ALTER TABLE "attendance_records"
  ADD COLUMN "departure_minute" SMALLINT,
  ADD COLUMN "checked_in_at" TIMESTAMPTZ(6);

ALTER TABLE "attendance_corrections"
  ADD COLUMN "from_departure_minute" SMALLINT,
  ADD COLUMN "to_departure_minute" SMALLINT;

ALTER TABLE "attendance_records"
  ADD CONSTRAINT "attendance_records_departure_range" CHECK ("departure_minute" IS NULL OR "departure_minute" BETWEEN 0 AND 1439),
  ADD CONSTRAINT "attendance_records_departure_needs_arrival" CHECK ("departure_minute" IS NULL OR "arrival_minute" IS NOT NULL);
