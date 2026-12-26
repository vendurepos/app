import { randomUUID } from 'node:crypto';
import { Order, TransactionalConnection } from '@vendure/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TallyRegisterRead } from '../src/api/registers.controller';
import { TallyRegisterClosure } from '../src/entities/register.entities';
import { TallyCommand } from '../src/entities/tally-command.entity';
import type { CommandResult, OrderRefundPayload } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

type Session = { sessionId: string; registerId: string };
type Figures = Record<string, number>;
type Tender = NonNullable<Parameters<typeof orderCommand>[1]>[number] & { sessionId?: unknown };
const now = () => new Date().toISOString();
const cash = (amountMinor: number) => ({ clientPaymentId: randomUUID(), method: 'cash' as const, amountMinor });
const split = (sessionId: string) => [{ ...cash(600), sessionId }, cash(400)];
const envelope = (type: string, payload: Record<string, unknown>, version = 1) => ({
  id: randomUUID(), type, version, createdAt: now(), deviceId: 'read-till', attempt: 1, payload,
});

const closure = (session: Session, options: {
  number?: number; orderIds?: string[]; counted: Figures; refundIds?: string[]; heldPayments?: TallyRegisterClosure['heldPayments'];
}, version = 7) => envelope('register.closure.submit', {
  ...session, closureId: randomUUID(), number: 1, openedAt: now(), closedAt: now(), tillExpected: { cash: 10000 },
  periodSalesTotalMinor: 0, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 0, perpetualRefundsTotalMinor: 0,
  unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '3.0.0-next.1', orderIds: [], movementIds: [], ...options,
}, version);

describe('payment sessions (order.create 17 and register contract 7)', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, variantIds, decode } = environment;
  let connection: TransactionalConnection;
  let base: string;

  beforeAll(async () => {
    await environment.init();
    connection = server.app.get(TransactionalConnection);
    base = await server.app.getUrl();
  });
  afterAll(() => server.destroy());

  async function applied(command: unknown, status = 'applied'): Promise<CommandResult> {
    const response = await fetch(`${base}/tally/v1/commands`, { method: 'POST',
      headers: { Authorization: `Bearer ${adminClient.getAuthToken()}`, 'Content-Type': 'application/json', 'X-Tally-Protocol': '1' },
      body: JSON.stringify({ commands: [command] }),
    });
    expect(response.status).toBe(200);
    const result = (await response.json()).results[0];
    expect(result.status, JSON.stringify(result.error)).toBe(status);
    return result;
  }

  async function open(registerId: string = randomUUID(), version = 1): Promise<Session> {
    const session = { sessionId: randomUUID(), registerId };
    await applied(envelope('register.session.open', { ...session, openedAt: now(), countedFloatMinor: 10000 }, version));
    return session;
  }

  async function get({ registerId }: Session): Promise<TallyRegisterRead> {
    const response = await fetch(`${base}/tally/v1/registers/${registerId}`, {
      headers: { Authorization: `Bearer ${adminClient.getAuthToken()}` },
    });
    expect(response.status).toBe(200);
    return response.json();
  }

  async function live(session: Session, expected: Figures, salesCount?: number) {
    const read = await get(session);
    expect(read.session!.expected).toEqual(expected);
    if (salesCount !== undefined) expect(read.session!.salesCount).toBe(salesCount);
  }

  async function closed(session: Session, expected: Figures, variance?: Figures) {
    const item = (await get(session)).closures.items.find(row => row.sessionId === session.sessionId)!;
    expect(item.expected).toEqual(expected);
    if (variance) expect(item.variance).toEqual(variance);
  }

  function sale(session: Session, payments: Tender[] = [cash(1000)], quantity = 1) {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity, unitPriceMinor: 800 }], payments);
    const createdAt = now();
    Object.assign(command.payload, session, { createdAt });
    return { ...command, createdAt, version: 17 };
  }

  async function sell(session: Session, payments?: Tender[], quantity = 1) {
    const command = sale(session, payments, quantity);
    const result = await applied(command);
    return { clientOrderId: command.payload.clientOrderId, orderId: result.serverRefs!.orderId, result };
  }

  async function invalid(command: ReturnType<typeof sale>, message: string) {
    const result = await applied(command, 'rejected');
    expect(result.error).toMatchObject({ code: 'invalid_payload', message: expect.stringContaining(message) });
    expect(await connection.rawConnection.getRepository(TallyCommand).countBy({ id: command.id })).toBe(0);
  }

  it('m1: A keeps its held cash when the next session B completes the sale and A resends its closure', async () => {
    const a = await open();
    const p1 = cash(600);
    const heldPayments = [p1];
    const first = closure(a, { heldPayments, counted: { cash: 10611 } });
    await applied(first);
    await closed(a, { cash: 10600 }, { cash: 11 });
    const b = await open(a.registerId);
    const { clientOrderId } = await sell(b, [{ ...p1, sessionId: a.sessionId }, cash(400)]);
    await live(b, { cash: 10400 }, 1);
    await applied(closure(b, { number: 2, orderIds: [clientOrderId], counted: { cash: 10388 } }));
    await closed(b, { cash: 10400 }, { cash: -12 });
    await closed(a, { cash: 10600 });
    const replay = await applied(first, 'duplicate');
    expect(replay.register!.closure!.expected).toEqual({ cash: 10600 });
    const row = await connection.rawConnection.getRepository(TallyRegisterClosure).findOneByOrFail({ sessionId: a.sessionId });
    expect(row.heldPayments).toEqual(heldPayments);
  });

  it('m2: A counts its cash live while B counts the sale and only its own cash through a v5 closure', async () => {
    const a = await open(), b = await open();
    const { clientOrderId } = await sell(b, split(a.sessionId));
    await live(a, { cash: 10600 }, 0);
    await live(b, { cash: 10400 }, 1);
    await applied(closure(b, { orderIds: [clientOrderId], counted: { cash: 10400 } }, 5));
    await closed(b, { cash: 10400 });
  });

  it('m3: A’s v5 closure counts no cash from B’s order when A omits it from orderIds', async () => {
    const a = await open(), b = await open();
    const { clientOrderId } = await sell(b, split(a.sessionId));
    await applied(closure(b, { orderIds: [clientOrderId], counted: { cash: 10400 } }, 5));
    await applied(closure(a, { counted: { cash: 10000 } }, 5));
    await closed(a, { cash: 10000 });
  });

  it('m4: A counts the held method and amount in place of the sale payment with the same id', async () => {
    const a = await open();
    const p1 = cash(600);
    const { clientOrderId } = await sell(a, [p1, cash(400)]);
    const heldPayments = [{ clientPaymentId: p1.clientPaymentId, method: 'external', amountMinor: 550 }];
    await applied(closure(a, { orderIds: [clientOrderId], heldPayments, counted: { cash: 10411, external: 545 } }));
    await closed(a, { cash: 10400, external: 550 }, { cash: 11, external: -5 });
  });

  it('m5: A counts a held external payment even when no order has its id', async () => {
    const a = await open();
    const heldPayments = [{ clientPaymentId: randomUUID(), method: 'external', amountMinor: 250 }];
    await applied(closure(a, { heldPayments, counted: { cash: 10000, external: 250 } }));
    await closed(a, { cash: 10000, external: 250 }, { cash: 0, external: 0 });
  });

  it('m6: B excludes cash attributed to A and A’s empty closure stays unchanged', async () => {
    const a = await open();
    await applied(closure(a, { counted: { cash: 10000 } }));
    const b = await open();
    await sell(b, split(a.sessionId));
    await closed(a, { cash: 10000 });
    await live(b, { cash: 10400 }, 1);
  });

  it('m7: B excludes cash attributed to an unknown session without warning on the sale', async () => {
    const b = await open();
    const { clientOrderId, result } = await sell(b, split(randomUUID()));
    expect(result).not.toHaveProperty('warnings');
    await live(b, { cash: 10400 });
    await applied(closure(b, { orderIds: [clientOrderId], counted: { cash: 10400 } }));
    await closed(b, { cash: 10400 });
  });

  it.each([5, 7])('m8: A counts a sessionless v2 order only in its v%i closure', async version => {
    const a = await open();
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }], [cash(1000)], undefined, { version: 2 });
    await applied(command);
    await live(a, { cash: 10000 }, 0);
    await applied(closure(a, { orderIds: [command.payload.clientOrderId], counted: { cash: 11000 } }, version));
    await closed(a, { cash: 11000 });
  });

  it('m9: A counts both its alias’s order and the payment B’s order assigns to that alias', async () => {
    const a = await open();
    const s2 = await open(a.registerId, 2);
    const b = await open();
    const o1 = await sell(s2);
    const o2 = await sell(b, split(s2.sessionId));
    await live(a, { cash: 11600 }, 1);
    await applied(closure(a, { orderIds: [o1.clientOrderId, o2.clientOrderId], counted: { cash: 11600 } }));
    await closed(a, { cash: 11600 });
  });

  it('m10: A counts 800 cash and B counts only the 200 left under the order total', async () => {
    const a = await open(), b = await open();
    const { clientOrderId } = await sell(b, [{ ...cash(800), sessionId: a.sessionId }, { method: 'external', amountMinor: 500 }]);
    await live(a, { cash: 10800 });
    await live(b, { cash: 10000, external: 200 });
    await applied(closure(b, { orderIds: [clientOrderId], counted: { cash: 10000, external: 200 } }));
    await closed(b, { cash: 10000, external: 200 });
  });

  it('m11: A counts both sales but only the first amount for a repeated payment id', async () => {
    const a = await open();
    const payment = cash(1000);
    const first = await sell(a, [payment]);
    const second = await sell(a, [{ ...payment, amountMinor: 2000 }], 2);
    await live(a, { cash: 11000 }, 2);
    await applied(closure(a, { orderIds: [first.clientOrderId, second.clientOrderId], counted: { cash: 11000 } }));
    await closed(a, { cash: 11000 });
  });

  it('m12: A counts the second sale when a rejected order used the same payment id', async () => {
    const a = await open();
    const payment = cash(1000);
    const { orderId } = await sell(a, [payment]);
    await connection.rawConnection.getRepository(Order).update(decode(orderId), { customFields: { tallyRejected: true } });
    await sell(a, [payment]);
    await live(a, { cash: 11000 }, 1);
  });

  it('m13: A counts each payment without an id and ignores a non-array payment record', async () => {
    const a = await open();
    const { orderId } = await sell(a);
    const orders = connection.rawConnection.getRepository(Order);
    const payment = { method: 'cash', amountMinor: 300 };
    for (const [payments, expected] of [
      [[payment, payment], { cash: 10600 }],
      [[{ ...payment, sessionId: a.sessionId }], { cash: 10300 }],
      [{ sessionId: a.sessionId }, { cash: 10000 }],
    ] as const) {
      await orders.update(decode(orderId), { customFields: { tallyPayments: JSON.stringify(payments) } });
      await live(a, expected, 1);
    }
  });

  it('m14: A adds held cash and subtracts the named cash refund from its closure', async () => {
    const a = await open();
    const { clientOrderId, orderId } = await sell(a);
    const clientRefundId = randomUUID();
    const result = await applied(envelope('order.refund', { clientRefundId, orderId, ...a, createdAt: now(),
      lines: [], shippingMinor: 0, adjustmentMinor: 300, destination: 'original_method', reason: 'Returned at till', totalMinor: 300,
    } satisfies OrderRefundPayload));
    expect(result.refund!.totalMinor).toBe(300);
    await applied(closure(a, { orderIds: [clientOrderId], refundIds: [clientRefundId], heldPayments: [cash(250)], counted: { cash: 10950 } }));
    await closed(a, { cash: 10950 });
  });

  it('m15: A counts its sale once when the payment also names A', async () => {
    const a = await open();
    const { clientOrderId } = await sell(a, [{ ...cash(1000), sessionId: a.sessionId }]);
    await live(a, { cash: 11000 }, 1);
    await applied(closure(a, { orderIds: [clientOrderId], counted: { cash: 11000 } }));
    await closed(a, { cash: 11000 });
  });

  it('m16: A counts its sale with an empty heldPayments list', async () => {
    const a = await open();
    const { clientOrderId } = await sell(a);
    await applied(closure(a, { orderIds: [clientOrderId], heldPayments: [], counted: { cash: 11000 } }));
    await closed(a, { cash: 11000 });
  });

  it('g1: version 17 applies a sale without a payment session', async () => {
    await applied(sale(await open()));
  });

  it('g2: versions 15 and 16 reject a payment session before recording the command', async () => {
    const a = await open();
    for (const version of [15, 16]) {
      const command = sale(a, [{ ...cash(1000), sessionId: a.sessionId }]);
      await invalid({ ...command, version }, `payments[0].sessionId: requires order.create version 17, command is version ${version}`);
    }
  });

  it('g3: version 17 rejects invalid payment session ids before recording the command', async () => {
    const a = await open();
    for (const sessionId of ['', 'x'.repeat(37), 5, null]) {
      await invalid(sale(a, [{ ...cash(1000), sessionId }]), 'payments[0].sessionId: expected 1 to 36 characters');
    }
  });

  it('g4: versions 16 and 17 reject fractional quantities before recording the command', async () => {
    const a = await open();
    for (const version of [16, 17]) {
      const command = sale(a);
      command.payload.lines[0].quantity = 1.5;
      await invalid({ ...command, version }, 'lines[0].quantity');
    }
  });
});
