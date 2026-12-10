// Add-on groups on a synced menu item (cloud_menu_items.options, migration 0009).

/** One add-on group of a menu item, as stored in cloud_menu_items.options. */
export type MenuOptionGroup = { name: string; min: number; max: number; ids: number[] };

/**
 * An item's add-on groups as the till sent them, reduced to what is safe to
 * store: at most 8 groups of 30 options, as a JSON string (or null).
 */
export function cleanOptions(raw: unknown): string | null {
  if (!Array.isArray(raw)) return null;
  const groups: MenuOptionGroup[] = [];
  for (const g of raw.slice(0, 8)) {
    const ids = [...new Set((Array.isArray(g?.ids) ? g.ids : []).map((v: unknown) => Math.trunc(Number(v))).filter((v: number) => v > 0))].slice(0, 30) as number[];
    const name = String(g?.name ?? "").trim().slice(0, 40);
    if (!name || !ids.length) continue;
    const min = Math.max(0, Math.min(ids.length, Math.trunc(Number(g?.min) || 0)));
    const max = Math.max(0, Math.min(ids.length, Math.trunc(Number(g?.max) || 0)));
    groups.push({ name, min, max: max && max < min ? min : max, ids });
  }
  return groups.length ? JSON.stringify(groups) : null;
}

/** The add-on groups stored on a menu row; never throws. */
export function readOptions(raw: unknown): MenuOptionGroup[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((g) => g && Array.isArray(g.ids)) : [];
  } catch {
    return [];
  }
}
