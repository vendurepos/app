import { closeSession, formatClosureDate, openSession, stampDiscarded, writeClosure, type Closure } from '@tallyui/pos';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import * as ordersDb from './orders-db';
import { zReportLines } from './z-report';

vi.mock('./storage', () => ({ createStorage: () => getRxStorageMemory() }));

const record = (sessionId: string) => ({ at: '2026-09-30T12:00:00.000Z', sessionId, approvedBy: 'manager-1', approvedByName: 'Mia Manager' });
const draftData = (legSession: string) => JSON.stringify({
  id: 'draft-1', currency: 'EUR', parkedBy: 'cashier@example.com', lineItems: [{ id: 'l1', name: 'Mug' }], totalMinor: 500,
  payments: [{ id: 'leg-1', method: 'cash', amountMinor: 500, status: 'captured', takenAt: '2026-09-30T10:00:00.000Z', sessionId: legSession }],
});
const datetime = formatClosureDate('2026-09-30T12:00:00.000Z', { timezone: 'UTC', locale: 'en' }).datetime;

async function withRegister(name: string, run: (till: {
  drafts: Awaited<ReturnType<typeof ordersDb.openOrderStore>>['orders']['database']['collections']['order_drafts'];
  open(): Promise<string>;
  zOf(sessionId: string, counted: number): Promise<string[]>;
}) => Promise<void>) {
  const store = await ordersDb.openOrderStore(name, 'web');
  try {
    const register = ordersDb.registerCollections(store.orders)!;
    const storeKey = ordersDb.ordersDatabaseName({ url: 'https://store.example', channelToken: name } as Parameters<typeof ordersDb.ordersDatabaseName>[0]);
    const drafts = store.orders.database.collections.order_drafts;
    const open = async () => (await openSession(register.sessions, {
      registerId: 'drawer-1', expectedFloatMinor: null, countedFloatMinor: 10000, openedBy: 'cashier@example.com',
      businessDay: { year: 2026, month: 9, day: 30 }, storeKey,
    })).id;
    const zOf = async (sessionId: string, counted: number) => {
      const closed = await closeSession(register.sessions, sessionId, { counted: { cash: counted }, closedBy: 'cashier@example.com' });
      const closure = await writeClosure({
        closures: register.closures, register: register.sessions, storeKey, session: closed, counted, otherTenders: {},
        movements: [], orders: [], drafts: (await drafts.find().exec()).map((doc) => doc.toJSON()), currency: 'EUR', liveLegs: [], softwareVersion: 'test',
      });
      return zReportLines(closure.toJSON() as Closure, { store: 'Shop', currency: 'EUR', timezone: 'UTC', locale: 'en', printedAt: '2026-09-30T17:01:00.000Z' }, englishT);
    };
    await run({ drafts, open, zOf });
  } finally {
    await store.close();
  }
}

// Z1 (U11, desk condition 5): a parked sale discarded with a manager's approval keeps its leg in the tenders of the session
// that took it. On TallyUI 6.41.0 a parked sale's leg taken in the session counts in that session's sales total, so the
// sales total matches the tenders; the discarded line is information only. Absolute figures.
it('Z1: counts the discarded sale’s cash leg in the tenders and the sales total, and prints one discarded line', async () => {
  await withRegister('z_report_discarded_1', async ({ drafts, open, zOf }) => {
    const session = await open();
    await drafts.insert({ id: 'draft-1', data: stampDiscarded(draftData(session), record(session)), customerName: '', itemCount: 1, total: 500, parkedAt: '2026-09-30T10:05:00.000Z' });
    const lines = await zOf(session, 10500);
    const discarded = `Discarded parked sale draft-1: €5.00, approved by Mia Manager, ${datetime}`;
    expect(lines).toContain('Cash expected €105.00');
    expect(lines).toContain('Sales total €5.00');
    expect(lines).toContain(discarded);
    expect(lines.filter((line) => line.includes('draft-1'))).toEqual([discarded]);
  });
});

// Z2 (U11): session A took the leg, session B recorded the discard. TallyUI names the sale on B's Z with no amount, and
// B's figures hold none of it: the leg stays in A's tenders.
it('Z2: names a sale discarded in this session whose legs are in another, with no amount and no money', async () => {
  await withRegister('z_report_discarded_2', async ({ drafts, open, zOf }) => {
    const a = await open();
    await drafts.insert({ id: 'draft-1', data: draftData(a), customerName: '', itemCount: 1, total: 500, parkedAt: '2026-09-30T10:05:00.000Z' });
    await zOf(a, 10500);
    const b = await open();
    const draft = await drafts.findOne('draft-1').exec();
    await draft!.incrementalPatch({ data: stampDiscarded(draftData(a), record(b)) });
    const lines = await zOf(b, 10000);
    const discarded = `Discarded parked sale draft-1: approved by Mia Manager, ${datetime}`;
    expect(lines).toContain('Sales total €0.00');
    expect(lines).toContain('Cash expected €100.00');
    expect(lines).toContain(discarded);
    expect(lines.filter((line) => line.includes('draft-1'))).toEqual([discarded]);
  });
});
