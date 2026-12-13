const pad = (n: number) => String(n).padStart(2, '0');

/** "14:38" for a register opened today, "Mon 16 Nov 14:38" (en-GB) for one left open from another day, the day in the till's date locale (language-setting.ts dateLocale, #897); device time, as the till's clock. */
export function openSince(opened: Date, now: Date, locale: string): string {
  const time = `${pad(opened.getHours())}:${pad(opened.getMinutes())}`;
  return opened.toDateString() === now.toDateString() ? time : `${new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short' }).format(opened)} ${time}`;
}
