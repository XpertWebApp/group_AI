-- Dida Travel (DDT) and Smyrooms (SMYX) → AVOID priority
-- Oliver confirmed in Phase 2 Q&A: these suppliers are "last resort only".
-- Mapping: last-resort = AVOID tier (allocated only when no HIGH/MEDIUM/LOW
-- supplier can fill the room; still eligible, just never picked first).
--
-- Idempotent: safe to re-run.

UPDATE "app"."supplier_limits"
SET "priority" = 'AVOID'
WHERE "supplier_code" IN ('DDT', 'SMYX');
