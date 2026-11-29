/**
 * The add-on options chosen on a sold line, as their ids.
 *
 * Kept on the line as JSON, one entry per option. Unreadable is none: the
 * drink itself still pours. Mirrors lineAddonIds in core/variant-recipes.ts;
 * the parity suite fails the build if they drift apart.
 */
export function lineAddonIds(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((a) => (a && typeof a === 'object' ? String(a.option_id ?? '') : '')).filter(Boolean);
  } catch {
    return [];
  }
}
