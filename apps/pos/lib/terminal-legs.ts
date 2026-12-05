import { defaultStore, type KeyValueStore, type Session } from './session';

export const TERMINAL_LEGS_KEY = 'vendurepos.till.terminalLegs';
/** Legs remembered per store; a held leg is settled long before 50 newer card legs are taken. */
export const TERMINAL_LEGS_MAX = 50;
export interface TerminalLegRecord { methodId: string; readerId: string }
export interface TerminalLegStore { load(clientPaymentId: string): TerminalLegRecord | null; save(clientPaymentId: string, record: TerminalLegRecord): void }

/** The till's record of which method and reader took each card-reader leg, for this store and channel. */
export function terminalLegStore(session: Pick<Session, 'url' | 'channelToken'>, store?: KeyValueStore): TerminalLegStore {
  const key = `${TERMINAL_LEGS_KEY}:${session.url}|${session.channelToken ?? ''}`;
  function entries(): [string, TerminalLegRecord][] {
    try {
      const pairs = JSON.parse((store ?? defaultStore()).getItem(key) ?? '[]');
      return Array.isArray(pairs) && pairs.every(pair => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string'
        && typeof pair[1]?.methodId === 'string' && pair[1].methodId.length > 0
        && typeof pair[1]?.readerId === 'string' && pair[1].readerId.length > 0) ? pairs : [];
    } catch { return []; }
  }
  return {
    load(id) { return entries().find(([legId]) => legId === id)?.[1] ?? null; },
    save(id, { methodId, readerId }) {
      const pairs = entries().filter(([legId]) => legId !== id);
      pairs.push([id, { methodId, readerId }]);
      try { (store ?? defaultStore()).setItem(key, JSON.stringify(pairs.slice(-TERMINAL_LEGS_MAX))); } catch { return; }
    },
  };
}
