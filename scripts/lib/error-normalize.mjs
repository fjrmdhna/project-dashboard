/**
 * Shared SQL helpers for grouping ACK error messages on Sanitation Report.
 *
 * Raw Oracle Fusion & Netgear ACK messages often include dynamic identifiers
 * (timestamps, trailing whitespace, multi-line text). Normalizing them keeps
 * the hourly JSONB snapshot compact and groups identical failure causes so
 * ops can see the top blockers immediately.
 */

export const MAX_ERROR_LABEL_LENGTH = 180
export const UNSPECIFIED_ACK_ERROR = 'Unspecified ACK error'

/**
 * Returns a PostgreSQL expression that trims, collapses whitespace, replaces
 * blank values with a readable fallback, and truncates long error text.
 *
 * @param {string} expr SQL expression evaluating to text (e.g. `a.error_message`).
 * @returns {string}
 */
export function normalizeErrorSql(expr) {
  return `coalesce(
    nullif(
      left(
        btrim(regexp_replace(coalesce(${expr}::text, ''), '[[:space:]]+', ' ', 'g')),
        ${MAX_ERROR_LABEL_LENGTH}
      ),
      ''
    ),
    '${UNSPECIFIED_ACK_ERROR}'
  )`
}

/**
 * Normalizes a raw JS error label string consistently with `normalizeErrorSql`.
 *
 * @param {string | null | undefined} value
 * @returns {string}
 */
export function normalizeErrorLabel(value) {
  const collapsed = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!collapsed) return UNSPECIFIED_ACK_ERROR
  return collapsed.slice(0, MAX_ERROR_LABEL_LENGTH)
}
