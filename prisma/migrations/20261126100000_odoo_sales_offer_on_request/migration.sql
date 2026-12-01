-- Add Odoo Sales Offer ID + number to booking_requests.
-- These are sent by Odoo when it creates a request via POST /odoo-api/requests
-- and echoed back on every outgoing webhook event (G5, Q6).
-- Nullable: existing Wix-originated requests have no Sales Offer reference.

ALTER TABLE "app"."booking_requests"
  ADD COLUMN IF NOT EXISTS "odoo_sales_offer_id"     INTEGER,
  ADD COLUMN IF NOT EXISTS "odoo_sales_offer_number" VARCHAR(64);
