import type { useRegisterSession } from '@tallyui/pos';
import type { AppT } from './app-strings';

type Conflict = ReturnType<typeof useRegisterSession>['conflict'];

/** A session in one of these states is being counted or closed; open, conflict, superseded and abandoned are not. */
export function isClosingStatus(status: string | undefined): boolean {
  return status === 'counting' || status === 'closed';
}

/** The card's one line about the other till, the plainest first. */
export function registerConflictText(conflict: Conflict, t: AppT, locale: string): string {
  if (!conflict) return t('vendurepos.register_conflict.open_elsewhere');
  if (conflict.takingOver) return t('vendurepos.register_conflict.taking_over');
  const till = conflict.deviceName?.trim() || t('vendurepos.register_conflict.unnamed_till');
  const openedAt = conflict.openedAt ? new Date(conflict.openedAt) : null;
  const since = openedAt && !Number.isNaN(openedAt.getTime()) ? openedAt.toLocaleString(locale) : null;
  const by = conflict.openedBy || null;
  if (since !== null && by !== null) return t('vendurepos.register_conflict.open_on_since_by', { till, since, by });
  if (since !== null) return t('vendurepos.register_conflict.open_on_since', { till, since });
  if (by !== null) return t('vendurepos.register_conflict.open_on_by', { till, by });
  return t('vendurepos.register_conflict.open_on', { till });
}

/** Take over is offered only from register contract 2 (ADR-078); before it the store cannot hand a register over. */
export function canTakeOver(registerContract: number | undefined): boolean {
  return (registerContract ?? 0) >= 2;
}
