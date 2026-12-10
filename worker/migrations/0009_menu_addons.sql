-- Add-ons on the online menu. An add-on (Extra cheese) is a menu row marked
-- is_addon: it is priced like any item but listed only under the items it
-- goes on. `options` on an item is its add-on groups as JSON:
--   [{ "name": "Toppings", "min": 0, "max": 2, "ids": [12, 13] }]
ALTER TABLE cloud_menu_items ADD COLUMN is_addon INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cloud_menu_items ADD COLUMN options TEXT;
