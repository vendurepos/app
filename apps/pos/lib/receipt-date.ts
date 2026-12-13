/**
 * A receipt's date and time, the same on the screen, the Standard print and the thermal print (#897, desk ruling 2026-12-13):
 * medium date and short time (no seconds) in `locale` (dateLocale), on the device's time zone. ICU's narrow and plain no-break
 * spaces become plain spaces, so every surface prints the same characters (a thermal code page has neither).
 * An unparseable date is returned as given, as TallyUI's default formatDate.
 */
export function receiptDate(iso: string, locale: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(parsed).replace(/[\u00a0\u202f]/g, ' ');
}
