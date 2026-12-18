import {
  dropRegisterCommands, REGISTER_COMMAND_DROPPED, type RegisterCommand, type RegisterCommandCollection,
  type RegisterDropRefusal, type RegisterSession, type RegisterSessionCollection, watchFresh,
} from '@tallyui/pos';
import { useEffect, useState } from 'react';
import { combineLatest } from 'rxjs';
import { STORE_CODES, type ApprovalFailureCode } from './manager-approval';
import { sessionContext, type Session } from './session';

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** #1102: a store that records a manager's drop of till updates advertises its limits in /info. */
export type DropLimits = { maxCommands: number; maxBytes: number; maxRowBytes?: number };
export function dropLimits(info: unknown): DropLimits | null {
  const flag = isObject(info) && info.droppedCommands;
  if (!isObject(flag) || flag.v !== 1) return null;
  const { maxCommands, maxBytes, maxRowBytes } = flag;
  if (typeof maxCommands !== 'number' || !Number.isSafeInteger(maxCommands) || maxCommands <= 0
    || typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) return null;
  if (typeof maxRowBytes === 'number' && Number.isSafeInteger(maxRowBytes) && maxRowBytes >= maxBytes) {
    return { maxCommands, maxBytes, maxRowBytes };
  }
  return { maxCommands, maxBytes };
}

/** #1168: the store measures the dropped list as UTF-8 bytes of its JSON (register-approval.service.ts), so the till does too. */
export function dropBytes(commands: readonly DroppableCommand[]): number {
  return new TextEncoder().encode(JSON.stringify(commands)).length;
}
export type DropSelection = { selected: DroppableCommand[]; oversized: DroppableCommand[]; held: DroppableCommand[] };
export function fitDropSelection(rows: readonly DroppableCommand[], limits: DropLimits): DropSelection {
  const selected: DroppableCommand[] = [];
  const oversized: DroppableCommand[] = [];
  const held: DroppableCommand[] = [];
  // #1174 (a): a register's updates go in order, so every later row on a register with an oversized row stays (desk 2026-12-18).
  const oversizedRegisters = new Set<string>();
  let bytes = 2; // Array brackets.
  let full = false;
  for (const row of rows) {
    if (oversizedRegisters.has(row.registerId)) {
      held.push(row);
      continue;
    }
    const rowBytes = dropBytes([row]);
    if (rowBytes > (limits.maxRowBytes ?? limits.maxBytes)) {
      oversized.push(row);
      oversizedRegisters.add(row.registerId);
      continue;
    }
    if (full || selected.length >= limits.maxCommands) continue;
    // #1174 part 2: a row over the batch limit but within maxRowBytes is dropped alone, in its own request.
    if (rowBytes > limits.maxBytes) {
      if (selected.length === 0) selected.push(row);
      full = true;
      continue;
    }
    const nextBytes = bytes + rowBytes - 2 + (selected.length ? 1 : 0);
    if (nextBytes <= limits.maxBytes) {
      selected.push(row);
      bytes = nextBytes;
    } else full = true;
  }
  return { selected, oversized, held };
}

// TallyUI's NON_BLOCKING_REJECTIONS (outbox/register-outbox.ts:17, not exported from the package index): already final, so never offered for a drop.
const SETTLED_CODES = new Set(['register_session_superseded', 'register_session_abandoned', REGISTER_COMMAND_DROPPED]);
export type DroppableCommand = {
  commandId: string; registerId: string; type: RegisterCommand['type']; seq: number; createdAt: string; code: string | null; payload: Record<string, unknown>;
};
export function droppableCommands(rows: readonly RegisterCommand[]): DroppableCommand[] {
  return rows.filter(row => row.syncStatus === 'rejected' && !SETTLED_CODES.has(row.error?.code ?? ''))
    .map(({ commandId, registerId, type, seq, createdAt, error, payload }) => ({
      commandId, registerId, type, seq, createdAt, code: error?.code ?? null, payload: JSON.parse(JSON.stringify(payload)),
    }))
    .sort((a, b) => a.registerId.localeCompare(b.registerId) || a.seq - b.seq);
}

// Match dropRegisterCommands' conflict_open rule (TallyUI register-adoption.ts:262-268).
export function dropOffered(rows: DroppableCommand[], sessions: Pick<RegisterSession, 'id' | 'status'>[]): DroppableCommand[] {
  return rows.filter(row => {
    if (row.type !== 'register.session.open') return true;
    const status = sessions.find(session => session.id === row.payload.sessionId)?.status;
    return status !== 'conflict' && !(row.code === 'register_session_already_open' && (status === 'open' || status === 'counting'));
  });
}

export function useDroppableCommands(commands: RegisterCommandCollection | null, sessions: RegisterSessionCollection | null) {
  const [offered, setOffered] = useState<DroppableCommand[]>([]);
  useEffect(() => {
    setOffered([]);
    if (!commands || !sessions) return;
    const subscription = combineLatest([
      watchFresh(commands, { selector: { syncStatus: 'rejected' } }),
      watchFresh(sessions, { selector: {} }),
    ]).subscribe(([rows, found]) => setOffered(dropOffered(droppableCommands(rows), found)));
    return () => subscription.unsubscribe();
  }, [commands, sessions]);
  return commands && sessions ? offered : [];
}

/** The one money figure a cashier may see for a dropped till update: what was counted or moved, never what the till expected. */
export function droppedAmountMinor(command: Pick<DroppableCommand, 'type' | 'payload'>): number | null {
  const { type, payload } = command;
  let amount: unknown;
  if (type === 'register.session.open') amount = payload.countedFloatMinor;
  else if (type === 'register.movement.record') amount = payload.amountMinor;
  else if (type === 'register.session.transition' || type === 'register.closure.submit') {
    if (!isObject(payload.counted)) return null;
    const values = Object.values(payload.counted);
    if (!values.every((value): value is number => Number.isSafeInteger(value))) return null;
    amount = values.reduce((sum, value) => sum + value, 0);
  }
  return typeof amount === 'number' && Number.isSafeInteger(amount) ? amount : null;
}

export type DropFailureCode = ApprovalFailureCode | 'drop_too_large' | 'too_many' | 'mismatch';
export type DropRecord = { id: string; commandIds: string[]; droppedBy: string; approvedBy: string; approvedByName: string; droppedAt: string };
export type DropRequestResult = { ok: true; drop: DropRecord } | { ok: false; code: DropFailureCode };
export async function requestDroppedCommands(session: Session, input: {
  commands: DroppableCommand[]; droppedBy: string; username: string; password: string;
}, signal?: AbortSignal): Promise<DropRequestResult> {
  const { commands, droppedBy, username, password } = input;
  const response = await fetch(`${session.url}/tally/v1/register-approvals`, {
    method: 'POST', signal, headers: { ...sessionContext(session).headers, 'content-type': 'application/json' },
    body: JSON.stringify({ droppedCommands: commands, droppedBy, username, password }),
  }).catch(() => null);
  if (!response) return { ok: false, code: 'store_unreachable' };
  const body: unknown = await response.json().catch(() => null);
  if (response.status === 200) {
    const record = isObject(body) && body.drop;
    if (isObject(record)) {
      const { id, commandIds, droppedBy, approvedBy, approvedByName, droppedAt } = record;
      if (typeof id === 'string' && Array.isArray(commandIds) && commandIds.every(value => typeof value === 'string')
        && typeof droppedBy === 'string' && typeof approvedBy === 'string' && typeof approvedByName === 'string' && typeof droppedAt === 'string') {
        const sent = new Set(commands.map(c => c.commandId));
        if (new Set(commandIds).size !== sent.size || !commandIds.every(value => sent.has(value))) return { ok: false, code: 'mismatch' };
        return { ok: true, drop: { id, commandIds, droppedBy, approvedBy, approvedByName, droppedAt } };
      }
    }
    return { ok: false, code: 'failed' };
  }
  const code = isObject(body) && body.code;
  if (response.status === 413 && code === 'drop_too_large') return { ok: false, code: 'drop_too_large' };
  if (typeof code === 'string' && Object.hasOwn(STORE_CODES, code)) return { ok: false, code: STORE_CODES[code] };
  if (response.status === 401 || response.status === 403) return { ok: false, code: 'session_ended' };
  return { ok: false, code: 'failed' };
}

export type DropOutcome =
  | { ok: true; drop: DropRecord; dropped: string[]; refused: { commandId: string; reason: RegisterDropRefusal }[] }
  | { ok: false; code: DropFailureCode };
export async function dropRefusedCommands({
  session, commands, sessions, selected, limits, droppedBy, username, password, request = requestDroppedCommands, drop = dropRegisterCommands,
}: {
  session: Session; commands: RegisterCommandCollection; sessions: RegisterSessionCollection; selected: DroppableCommand[]; limits: DropLimits;
  droppedBy: string; username: string; password: string; request?: typeof requestDroppedCommands; drop?: typeof dropRegisterCommands;
}): Promise<DropOutcome> {
  if (selected.length === 0 || selected.length > limits.maxCommands) return { ok: false, code: 'too_many' };
  const maxBytes = selected.length === 1 ? (limits.maxRowBytes ?? limits.maxBytes) : limits.maxBytes;
  if (dropBytes(selected) > maxBytes) return { ok: false, code: 'drop_too_large' };
  const result = await request(session, { commands: selected, droppedBy, username, password });
  if (!result.ok) return result;
  const { dropped, refused } = await drop({ commands, sessions, commandIds: selected.map(c => c.commandId), storeRecordIds: [result.drop.id] });
  return { ok: true, drop: result.drop, dropped, refused };
}
