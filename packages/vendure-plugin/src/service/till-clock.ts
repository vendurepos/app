export function tillClockAtSale(command: { type: string; version: number; payload: unknown }): string | undefined {
  if (command?.type !== 'order.create' || typeof command.version !== 'number' || !(command.version >= 12)) return undefined;
  const { payload } = command;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload) || !Object.hasOwn(payload, 'meta')) return undefined;
  const { meta } = payload as { meta: unknown };
  if (!Array.isArray(meta) || meta.length !== 1) return undefined;
  const [entry] = meta;
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry) || Reflect.ownKeys(entry).length !== 2
    || !Object.hasOwn(entry, 'key') || !Object.hasOwn(entry, 'value') || entry.key !== 'Till clock at sale') return undefined;
  const { value } = entry;
  if (typeof value !== 'string' || value.length !== 24 || !Number.isFinite(Date.parse(value))) return undefined;
  return new Date(value).toISOString() === value ? value : undefined;
}

// A sale saved without the entry and sent again with it (or the other way round) is the same sale, so leave it out of the fingerprint.
export function withoutTillClock<T extends { type: string; version: number; payload: unknown }>(command: T): T {
  if (tillClockAtSale(command) === undefined) return command;
  const { meta, ...payload } = command.payload as Record<string, unknown>;
  return { ...command, payload };
}
