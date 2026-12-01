-- prisma-migrate-disable-transactions
-- Phase 2: Hold lifecycle, option period, and Odoo API migration
-- Scope: P1 (hold on send), P2 (selection), P4 (release), P8 (Odoo API)
-- Note: transactions disabled because ALTER TYPE ... ADD VALUE cannot be used
-- in the same transaction as a statement that references the new enum value.

-- ── New enum values for BookingGroupStatus ──────────────────────────────────
ALTER TYPE "app"."BookingGroupStatus" ADD VALUE IF NOT EXISTS 'held';
ALTER TYPE "app"."BookingGroupStatus" ADD VALUE IF NOT EXISTS 'selected';
ALTER TYPE "app"."BookingGroupStatus" ADD VALUE IF NOT EXISTS 'released';

-- ── New enum value for SettingCategory ──────────────────────────────────────
ALTER TYPE "app"."SettingCategory" ADD VALUE IF NOT EXISTS 'odoo_integration';

-- ── ProposalHotel: hold-on-send fields ──────────────────────────────────────
ALTER TABLE "app"."proposal_hotels"
  ADD COLUMN IF NOT EXISTS "hold_on_send" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "hold_group_id" UUID;

CREATE INDEX IF NOT EXISTS "proposal_hotels_hold_group_id_idx"
  ON "app"."proposal_hotels" ("hold_group_id");

ALTER TABLE "app"."proposal_hotels"
  ADD CONSTRAINT "proposal_hotels_hold_group_id_fkey"
  FOREIGN KEY ("hold_group_id") REFERENCES "app"."booking_groups"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

-- ── BookingGroup: Phase 2 hold / option lifecycle fields ────────────────────
ALTER TABLE "app"."booking_groups"
  ADD COLUMN IF NOT EXISTS "hold_type" VARCHAR(30),
  ADD COLUMN IF NOT EXISTS "option_ends_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "supplier_deadline" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "selected_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "released_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "external_request_id" VARCHAR(255);

CREATE INDEX IF NOT EXISTS "booking_groups_option_ends_at_idx"
  ON "app"."booking_groups" ("option_ends_at");

-- ── IdempotencyRecord: safe retries for Odoo → GroupHub calls ───────────────
CREATE TABLE IF NOT EXISTS "app"."idempotency_records" (
  "id"               UUID         NOT NULL DEFAULT gen_random_uuid(),
  "idempotency_key"  VARCHAR(255) NOT NULL,
  "endpoint"         VARCHAR(255) NOT NULL,
  "status_code"      INTEGER      NOT NULL,
  "response_body"    JSONB        NOT NULL,
  "created_at"       TIMESTAMPTZ  NOT NULL DEFAULT now(),
  "expires_at"       TIMESTAMPTZ  NOT NULL,

  CONSTRAINT "idempotency_records_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "idempotency_records_idempotency_key_key"
  ON "app"."idempotency_records" ("idempotency_key");

CREATE INDEX IF NOT EXISTS "idempotency_records_expires_at_idx"
  ON "app"."idempotency_records" ("expires_at");

-- ── OdooWebhookLog: outbound webhook delivery tracking ──────────────────────
CREATE TABLE IF NOT EXISTS "app"."odoo_webhook_logs" (
  "id"               UUID         NOT NULL DEFAULT gen_random_uuid(),
  "event"            VARCHAR(50)  NOT NULL,
  "group_ref"        VARCHAR(64),
  "request_ref"      INTEGER,
  "payload"          JSONB        NOT NULL,
  "response_status"  INTEGER,
  "response_body"    TEXT,
  "attempts"         INTEGER      NOT NULL DEFAULT 1,
  "last_attempt_at"  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  "delivery_status"  VARCHAR(20)  NOT NULL DEFAULT 'pending',
  "last_error"       TEXT,
  "created_at"       TIMESTAMPTZ  NOT NULL DEFAULT now(),

  CONSTRAINT "odoo_webhook_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "odoo_webhook_logs_event_idx"
  ON "app"."odoo_webhook_logs" ("event");

CREATE INDEX IF NOT EXISTS "odoo_webhook_logs_group_ref_idx"
  ON "app"."odoo_webhook_logs" ("group_ref");

CREATE INDEX IF NOT EXISTS "odoo_webhook_logs_delivery_status_idx"
  ON "app"."odoo_webhook_logs" ("delivery_status");

CREATE INDEX IF NOT EXISTS "odoo_webhook_logs_created_at_idx"
  ON "app"."odoo_webhook_logs" ("created_at");

-- ── Seed default Odoo integration settings ──────────────────────────────────
INSERT INTO "app"."settings" ("id", "category", "key", "value", "created_at", "updated_at")
VALUES
  (gen_random_uuid(), 'odoo_integration', 'webhook_url', NULL, now(), now()),
  (gen_random_uuid(), 'odoo_integration', 'webhook_secret', NULL, now(), now()),
  (gen_random_uuid(), 'odoo_integration', 'option_period_days', '10', now(), now()),
  (gen_random_uuid(), 'odoo_integration', 'option_buffer_hours', '48', now(), now()),
  (gen_random_uuid(), 'odoo_integration', 'default_markup_percent', '15', now(), now()),
  (gen_random_uuid(), 'odoo_integration', 'max_hotels_to_hold', '2', now(), now())
ON CONFLICT ("category", "key") DO NOTHING;
