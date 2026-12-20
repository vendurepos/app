import type { AppT } from './app-strings';
import type { DeviceCashier } from './device-cashier';
import { openSince } from './open-since';
import type { Session } from './session';

export function onTillSince(session: Pick<Session, 'kind' | 'signedInAt'>, chosen: Pick<DeviceCashier, 'since'> | null): Date | null {
  const value = session.kind === 'api-key' ? chosen?.since : session.signedInAt;
  if (typeof value !== 'string') return null;
  const since = new Date(value);
  return Number.isNaN(since.getTime()) ? null : since;
}

export function onTillText(store: string, since: Date | null, now: Date, locale: string, t: AppT): string {
  if (since === null) return store;
  const minutes = Math.max(0, Math.floor((now.getTime() - since.getTime()) / 60_000));
  const age = minutes < 60
    ? t('vendurepos.till_frame.on_till_minutes', { minutes })
    : t('vendurepos.till_frame.on_till_hours', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
  return [store, t('vendurepos.till_frame.on_till_since', { time: openSince(since, now, locale) }), age].join(' · ');
}
