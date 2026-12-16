-- Indexes for foreign keys that are read from the parent side (an encounter's vitals, an invoice's charges, a
-- receipt's lines, a staff member's pay) and had none, so those reads scanned the whole table.
-- CreateIndex
CREATE INDEX "vital_signs_encounter_id_idx" ON "vital_signs"("encounter_id");

-- CreateIndex
CREATE INDEX "diagnoses_encounter_id_idx" ON "diagnoses"("encounter_id");

-- CreateIndex
CREATE INDEX "clinical_notes_encounter_id_idx" ON "clinical_notes"("encounter_id");

-- CreateIndex
CREATE INDEX "prescriptions_encounter_id_idx" ON "prescriptions"("encounter_id");

-- CreateIndex
CREATE INDEX "diagnostic_orders_encounter_id_idx" ON "diagnostic_orders"("encounter_id");

-- CreateIndex
CREATE INDEX "referrals_encounter_id_idx" ON "referrals"("encounter_id");

-- CreateIndex
CREATE INDEX "incidents_patient_id_idx" ON "incidents"("patient_id");

-- CreateIndex
CREATE INDEX "charges_encounter_id_idx" ON "charges"("encounter_id");

-- CreateIndex
CREATE INDEX "charges_invoice_id_idx" ON "charges"("invoice_id");

-- CreateIndex
CREATE INDEX "invoices_encounter_id_idx" ON "invoices"("encounter_id");

-- CreateIndex
CREATE INDEX "refunds_patient_id_idx" ON "refunds"("patient_id");

-- CreateIndex
CREATE INDEX "statement_lines_import_id_idx" ON "statement_lines"("import_id");

-- CreateIndex
CREATE INDEX "stock_reservations_request_line_id_idx" ON "stock_reservations"("request_line_id");

-- CreateIndex
CREATE INDEX "stock_reservations_transfer_id_idx" ON "stock_reservations"("transfer_id");

-- CreateIndex
CREATE INDEX "stock_transfer_lines_transfer_id_idx" ON "stock_transfer_lines"("transfer_id");

-- CreateIndex
CREATE INDEX "goods_receipt_lines_receipt_id_idx" ON "goods_receipt_lines"("receipt_id");

-- CreateIndex
CREATE INDEX "receipt_discrepancies_receipt_id_idx" ON "receipt_discrepancies"("receipt_id");

-- CreateIndex
CREATE INDEX "dispense_lines_dispense_id_idx" ON "dispense_lines"("dispense_id");

-- CreateIndex
CREATE INDEX "payroll_entries_staff_id_idx" ON "payroll_entries"("staff_id");

-- CreateIndex
CREATE INDEX "payroll_adjustments_staff_id_idx" ON "payroll_adjustments"("staff_id");

-- CreateIndex
CREATE INDEX "payroll_advances_staff_id_idx" ON "payroll_advances"("staff_id");

-- CreateIndex
CREATE INDEX "advance_recoveries_entry_id_idx" ON "advance_recoveries"("entry_id");

-- CreateIndex
CREATE INDEX "leads_patient_id_idx" ON "leads"("patient_id");

-- CreateIndex
CREATE INDEX "conversations_patient_id_idx" ON "conversations"("patient_id");

-- CreateIndex
CREATE INDEX "conversations_lead_id_idx" ON "conversations"("lead_id");

-- CreateIndex
CREATE INDEX "workflow_runs_appointment_id_idx" ON "workflow_runs"("appointment_id");

-- CreateIndex
CREATE INDEX "escalations_review_id_idx" ON "escalations"("review_id");

-- CreateIndex
CREATE INDEX "refill_requests_patient_id_idx" ON "refill_requests"("patient_id");

-- CreateIndex
CREATE INDEX "support_tickets_patient_id_idx" ON "support_tickets"("patient_id");

