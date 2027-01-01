import type { AppT } from './app-strings';
import { openSince } from './open-since';
import { isClosingStatus } from './register-conflict';
import { sessionContext, type Session } from './session';

/** One row of the plugin's GET /tally/v1/registers (packages/vendure-plugin/src/api/registers.controller.ts). */
export type ListedRegister = {
  id: string; receivedAt: string; lastDeviceName: string | null;
  session: null | { status: 'open' | 'counting'; openedAt: string; openedBy: string | null; deviceName: string | null };
};
export type RegisterChoice = { id: string; label: string; status: string | null };

/** A register has no name of its own (the plugin's rows, not a Vendure entity): its last device's name, else "Register <first 8 of id>". */
export function registerLabel(register: Pick<ListedRegister, 'id' | 'lastDeviceName'>, t: AppT): string {
  return register.lastDeviceName?.trim() || t('vendurepos.register_choice.unnamed', { id: register.id.slice(0, 8) });
}

/** The register side sheet's title (CHECKLIST 6.6c): the bound register's last device name, or undefined (RegisterPanel then shows its own default title). */
export function registerTitle(listed: readonly Pick<ListedRegister, 'id' | 'lastDeviceName'>[], boundId: string): string | undefined {
  return listed.find((register) => register.id === boundId)?.lastDeviceName?.trim() || undefined;
}

/** The header bar's place (CHECKLIST 1.2, v2): the bound register is named only when the store lists more than one register. */
export function headerPlace(listed: readonly Pick<ListedRegister, 'id' | 'lastDeviceName'>[], boundId: string, t: AppT): { multiRegister: boolean; registerName?: string } {
  if (listed.length < 2) return { multiRegister: false };
  return { multiRegister: true, registerName: registerLabel(listed.find((register) => register.id === boundId) ?? { id: boundId, lastDeviceName: null }, t) };
}

/** "Open since 14:38 on Front till" (openSince's form; no " on …" without a device name); null without a live session or a listed register. */
export function registerStatus(register: ListedRegister | undefined, now: Date, t: AppT, locale: string): string | null {
  const session = register?.session;
  if (!session) return null;
  const time = openSince(new Date(session.openedAt), now, locale);
  return session.deviceName ? t('vendurepos.register_choice.open_since_on', { time, device: session.deviceName }) : t('vendurepos.register_choice.open_since', { time });
}

/** v2's "Which register is this device at?": this till's own register first under the own-register label (vendurepos.register_choice.this_device), then the others in the list's order. */
export function registerChoices(ownId: string, listed: readonly ListedRegister[], now: Date, t: AppT, locale: string): RegisterChoice[] {
  return [
    { id: ownId, label: t('vendurepos.register_choice.this_device'), status: registerStatus(listed.find(r => r.id === ownId), now, t, locale) },
    ...listed.filter(r => r.id !== ownId).map(r => ({ id: r.id, label: registerLabel(r, t), status: registerStatus(r, now, t, locale) })),
  ];
}

/** The Orders register filter (CHECKLIST 7.2): the bound drawer first, under its listed name (the own-register label only while the list lacks it), then the other listed registers in list order (Front desk, 2026-11-20: no own-register label duplicate). */
export function registerFilterOptions(boundId: string, listed: readonly Pick<ListedRegister, 'id' | 'lastDeviceName'>[], t: AppT): { value: string; label: string }[] {
  const bound = listed.find((register) => register.id === boundId);
  return [
    { value: boundId, label: bound ? registerLabel(bound, t) : t('vendurepos.register_choice.this_device') },
    ...listed.filter((register) => register.id !== boundId).map((register) => ({ value: register.id, label: registerLabel(register, t) })),
  ];
}

/** The cashier sheet's Register row (CHECKLIST 6.1): the bound register as the picker labels it, "Register <first 8>" when unlisted. */
export function boundRegisterLabel(ownId: string, listed: readonly ListedRegister[], boundId: string, t: AppT): string {
  if (boundId === ownId) return t('vendurepos.register_choice.this_device');
  return registerLabel(listed.find((register) => register.id === boundId) ?? { id: boundId, lastDeviceName: null }, t);
}

let tillHoldsSession = false;

/** Set by components/till-screen.tsx, which stays mounted under the Settings panel: the till holds a live session on its bound register. */
export function setTillHoldsSession(held: boolean): void {
  tillHoldsSession = held;
}

/** The till holds its register (Settings refuses another) while its session is open, or counting or closed until that session's closure is written (isClosingStatus). */
export function holdsRegister(status: string | undefined, closureWritten: boolean): boolean {
  return status === 'open' || (isClosingStatus(status) && !closureWritten);
}

/** Picking another register while this till holds a live session is refused; picking the bound one again never is. */
export function pickRefusal(picked: string, bound: string, t: AppT, holdsSession: boolean = tillHoldsSession): string | null {
  return holdsSession && picked !== bound ? t('vendurepos.register_choice.close_first') : null;
}

/** GET /tally/v1/registers with the session's headers; throws on a status other than 200. */
export async function fetchRegisters(session: Session, signal?: AbortSignal): Promise<ListedRegister[]> {
  const response = await fetch(`${session.url}/tally/v1/registers`, { headers: sessionContext(session).headers, signal });
  if (!response.ok) throw new Error(`GET /tally/v1/registers answered ${response.status}`);
  return (await response.json()).items;
}
