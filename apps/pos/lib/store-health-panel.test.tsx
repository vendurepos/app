// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { Session } from './session';
import { StoreHealthPanel } from './store-health-panel';

vi.mock('react-native', () => {
  const box = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return { Platform: { OS: 'ios' }, ScrollView: box, View: box };
});
vi.mock('@tallyui/components', () => {
  const box = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    Badge: box, Button: box, Card: box, CardContent: box, CardDescription: box, CardHeader: box, CardTitle: box, Dialog: box, DialogContent: box,
    DialogDescription: box, DialogTitle: box, HStack: box, Progress: box, Table: box, TableBody: box, TableCell: box, TableHead: box, TableHeader: box,
    TableRow: box, Text: box, VStack: box, orderReference: () => '', useT: () => englishT,
  };
});
vi.mock('./sync-cadence-card', () => ({ SyncCadenceCard: () => null }));

it('closing the panel ends the three store totals reads, which have no time limit', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const signals: AbortSignal[] = [];
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => { signals.push(init.signal!); return new Promise(() => {}); });
  const root = createRoot(document.createElement('div'));
  const ended = () => signals.map(signal => signal.aborted);
  try {
    await act(async () => root.render(createElement(StoreHealthPanel, {
      session: { url: 'https://store.test', token: 't' } as Session, ready: { ready: true }, waiting: 0, productCount: 0, variantCount: 0, catalogueSynced: true,
      collections: { products: null, orders: null, refunds: null, parked: null, closures: null }, attention: [], onRetry: async () => 0, onOpen: vi.fn(),
      onViewLog: vi.fn(), onCheckNow: async () => {}, onRedownload: async () => {}, redownloading: false,
    })));
    await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
    expect(ended()).toEqual([false, false, false]);
    await act(async () => root.unmount());
    expect(ended()).toEqual([true, true, true]);
  } finally { await act(async () => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); }
});
