-- Migration 0007: how the online menu describes tax ("GST is added to the
-- bill" vs "Prices include GST"), sent by the till from its own tax setting.
ALTER TABLE cloud_outlets ADD COLUMN price_note TEXT;
