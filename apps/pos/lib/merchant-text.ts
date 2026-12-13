/** The plugin stores merchant-entered text in varchar(255) columns and refuses NUL (ADR 0002). */
export const MERCHANT_TEXT_MAX = 255;

/** Which rule merchant-entered text breaks, or null when the value is acceptable; the caller words it (9.3bu). */
export function merchantTextProblem(value: string): 'too_long' | 'nul' | null {
  // UTF-16 code units, the same count as the plugin's check.
  if (value.length > MERCHANT_TEXT_MAX) return 'too_long';
  if (value.includes('\u0000')) return 'nul';
  return null;
}
