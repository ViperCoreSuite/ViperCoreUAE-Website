-- Migration 0010: owner self-service seat move (POST /move-device).
-- Apply to every edition database (uae-restaurant, uae-retail,
-- india-restaurant, india-retail), e.g.:
--   npx wrangler d1 execute vipercore-releases-india-restaurant --remote --file=migrations/0010_device_move.sql
--
-- When an owner moves their licence to a new computer, the computer it
-- replaces is set to 'inactive' and stamped here. The stamp is what limits
-- how often a seat can move (see src/recovery.ts).

ALTER TABLE tenant_devices ADD COLUMN replaced_at TEXT;
