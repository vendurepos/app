import { randomUUID } from 'node:crypto';
import {
  Order, Promotion, PromotionService, RequestContext, RequestContextService, StockLevel, TransactionalConnection,
} from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OrderCreateService, TallyCommand, TransientCommandError } from '../src';
import { markTallyRoute } from '../src/config/strategies';
import { CouponCodesService } from '../src/service/coupon-codes';
import type { CommandResult } from '../src/vendored/commands';
import { roundMicrosToMinor, taxMicros } from '../src/vendored/tax-exact';
import { bootstrapSecondInstance, createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

type Sale = ReturnType<typeof orderCommand>;
type Lines = Parameters<typeof orderCommand>[0];
type Price = { couponId: string; code: string; lines: Array<{ lineId: string; amountMinor: number }> };

describe('CPN-2b: order.create with Vendure coupon promotions', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, shopClient, variantIds, decode, encode, run } = environment;
  const instances: Awaited<ReturnType<typeof bootstrapSecondInstance>>['app'][] = [];
  let connection: TransactionalConnection;
  let ctx: RequestContext;
  let recipe: OrderCreateService;
  let ten: Promotion;
  beforeAll(async () => {
    await environment.init();
    connection = server.app.get(TransactionalConnection);
    ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    recipe = server.app.get(OrderCreateService);
    await adminClient.query(parse(`mutation SetStock($input: [UpdateProductVariantInput!]!) {
      updateProductVariants(input: $input) { id }
    }`), { input: [variantIds.mug[0], variantIds.beans[0]].map(id => ({ id, stockOnHand: 100 })) });
    ten = await promotion('TEN');
  });
  afterAll(async () => {
    for (const app of instances) await app.close();
    await server.destroy();
  });

  const minimum = (value: string) => [{ code: 'minimum_order_amount', arguments: [
    { name: 'amount', value }, { name: 'taxInclusive', value: 'false' },
  ] }];
  const percentage = (value: string) => [{ code: 'products_percentage_discount', arguments: [
    { name: 'discount', value }, { name: 'productVariantIds', value: JSON.stringify([variantIds.mug[0], variantIds.beans[0]]) },
  ] }];
  const fixed = (value: string) => [{ code: 'order_fixed_discount', arguments: [{ name: 'discount', value }] }];
  async function promotion(couponCode: string | null, overrides: Record<string, unknown> = {}) {
    const { createPromotion } = await adminClient.query(parse(`mutation Create($input: CreatePromotionInput!) {
      createPromotion(input: $input) { ... on Promotion { id enabled } ... on ErrorResult { message } }
    }`), { input: {
      couponCode, enabled: true, startsAt: '2020-01-01T00:00:00.000Z', endsAt: '2099-01-01T00:00:00.000Z',
      translations: [{ languageCode: 'en', name: `CPN-2b ${couponCode ?? 'automatic'}`, description: '' }],
      conditions: [], actions: percentage('10'), ...overrides,
    } });
    expect(createPromotion).toMatchObject({ enabled: true });
    return connection.getRepository(ctx, Promotion).findOneByOrFail({ id: decode(createPromotion.id) });
  }
  async function change(p: Promotion, changes: Record<string, unknown>) {
    const id = encode(p.id);
    const { updatePromotion } = await adminClient.query(parse(`mutation Change($input: UpdatePromotionInput!) {
      updatePromotion(input: $input) { ... on Promotion { id } ... on ErrorResult { message } }
    }`), { input: { id, ...changes } });
    expect(updatePromotion).toEqual({ id });
  }

  async function post(route: string, body: unknown) {
    const response = await fetch(`${await server.app.getUrl()}/tally/v1/${route}`, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminClient.getAuthToken()}`, 'X-Tally-Protocol': '1' },
    });
    expect(response.status).toBe(200);
    return response.json();
  }
  const submit = async (command: unknown): Promise<CommandResult> => (await post('commands', { commands: [command] })).results[0];
  const mug = () => ({ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 2000 });
  const beans = () => ({ variantId: variantIds.beans[0], quantity: 1, unitPriceMinor: 1000 });
  const gift = { custom: { name: 'Gift wrap', taxStatus: 'none' as const }, quantity: 1, unitPriceMinor: 1000, ratePpm: 0 };

  // Price the unchanged basket first. Feed those allocations into the till's tax calculation, then keep
  // only the till's own discounts in lines[].discountMinor and the top-level discountMinor.
  async function sale(codes: string[], input: Lines = [mug()], version = 6, pricesIncludeTax = false, customerId?: string) {
    const customer = customerId ? { customerId } : undefined;
    const command = orderCommand(input, undefined, customer, { pricesIncludeTax });
    Object.assign(command, { version });
    const { payload } = command;
    const answer = await post('coupons/price', { codes, lines: payload.lines, currency: payload.currency, pricesIncludeTax, customer });
    expect(answer.priced, JSON.stringify(answer)).toBeDefined();
    const priced: Record<string, Price> = answer.priced;
    const discounted = input.map(line => ({ ...line, discountMinor: line.discountMinor ?? 0 }));
    const displayCoupons: Array<{ code: string; amountMinor: number }> = [];
    const coupons = codes.map(code => {
      const price = priced[code];
      let discountMinor = 0, discountTaxMinor = 0, displayAmount = 0;
      const lines = price.lines.map(({ lineId, amountMinor }) => {
        const index = payload.lines.findIndex(line => line.clientLineId === lineId);
        const line = discounted[index];
        const inclusive = line.taxInclusive ?? pricesIncludeTax;
        const tax = (amount: number) => roundMicrosToMinor(taxMicros(amount, line.ratePpm ?? 250000, inclusive));
        const before = line.unitPriceMinor * line.quantity - line.discountMinor;
        const taxPart = tax(before) - tax(before - amountMinor);
        const net = inclusive ? amountMinor - taxPart : amountMinor;
        line.discountMinor += amountMinor;
        discountMinor += net;
        discountTaxMinor += taxPart;
        displayAmount += net + (pricesIncludeTax ? taxPart : 0);
        return { clientLineId: lineId, discountMinor: net, discountTaxMinor: taxPart };
      });
      displayCoupons.push({ code, amountMinor: displayAmount });
      return { couponId: price.couponId, code, discountMinor, discountTaxMinor, ...(version >= 9 ? { lines } : {}) };
    });
    const figures = orderCommand(discounted, undefined, customer, { pricesIncludeTax }).payload;
    const { subtotalMinor, taxMinor, totalMinor, taxByRate } = figures;
    Object.assign(payload, { coupons, subtotalMinor, taxMinor, totalMinor, taxByRate });
    payload.payments[0].amountMinor = totalMinor;
    Object.assign(payload.display!, { coupons: displayCoupons, taxMinor, totalMinor, discountMinor: figures.display!.discountMinor });
    return { command, coupons, displayCoupons };
  }

  async function recorded(command: Sale) {
    const result = await run(command);
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'applied', serverRefs: { totalMinor: command.payload.totalMinor } });
    const order = await connection.getRepository(ctx, Order).findOneOrFail({
      where: { id: decode(result.serverRefs!.orderId) }, relations: ['lines', 'promotions', 'surcharges', 'shippingLines'],
    });
    expect(order.totalWithTax).toBe(command.payload.totalMinor);
    return { result, order };
  }
  async function unstored(command: Sale) {
    expect(await connection.getRepository(ctx, TallyCommand).countBy({ id: command.id })).toBe(0);
    expect(await connection.getRepository(ctx, Order).countBy({ customFields: { tallyClientOrderId: command.payload.clientOrderId } })).toBe(0);
  }
  async function kept(command: Sale) {
    expect(await connection.getRepository(ctx, TallyCommand).findOneBy({ id: command.id })).toMatchObject({ status: 'rejected' });
    expect(await connection.getRepository(ctx, Order).countBy({ customFields: { tallyClientOrderId: command.payload.clientOrderId } })).toBe(0);
  }
  async function refused(command: Sale, code: string) {
    const result = await submit(command);
    expect(result).toMatchObject({ status: 'rejected', error: { code } });
    await (code === 'invalid_payload' ? unstored : kept)(command);
    return result.error!;
  }
  const stock = () => connection.getRepository(ctx, StockLevel).find({
    where: { productVariantId: decode(variantIds.mug[0]) }, select: ['stockOnHand', 'stockAllocated'], order: { id: 'ASC' },
  });
  const uses = (p: Promotion) => connection.getRepository(ctx, Order).createQueryBuilder('sale')
    .innerJoin('sale.promotions', 'promotion').where('promotion.id = :id', { id: p.id }).andWhere('sale.active = false').getCount();

  it.each([false, true])('C1/C2: two lines, different code case, pricesIncludeTax=%s', async inclusive => {
    const { command, displayCoupons } = await sale(['tEn'], [beans(), mug()], 6, inclusive);
    const { order } = await recorded(command);
    expect(order.couponCodes).toEqual(['TEN']);
    expect(order.promotions.map(p => p.id)).toEqual([ten.id]);
    expect(order.lines).toHaveLength(2);
    for (const line of order.lines) {
      expect(line.adjustments).toEqual([expect.objectContaining({ adjustmentSource: ten.getSourceId(), amount: expect.any(Number) })]);
      expect(line.adjustments[0].amount).toBeLessThan(0);
    }
    expect(order.surcharges.map(s => s.sku)).not.toContain('TALLY-ROUNDING');
    expect(JSON.parse(order.customFields.tallySnapshot!).display.coupons).toEqual(displayCoupons);
  });

  it('C3: an order-fixed discount with a remainder across two tax rates', async () => {
    const p = await promotion('ODD', { actions: fixed('101') });
    const { command, coupons } = await sale(['ODD'], [mug(), gift], 9);
    const { order } = await recorded(command);
    expect(new Set(order.lines.map(line => line.taxRate))).toEqual(new Set([0, 25]));
    for (const line of order.lines) {
      const allocation = coupons[0].lines!.find(row => row.clientLineId === line.customFields.tallyClientLineId)!;
      expect(line.discounts.find(d => d.adjustmentSource === p.getSourceId())!.amount).toBe(-allocation.discountMinor);
    }
  });

  it('C4: order actions follow priority while couponCodes follow the till', async () => {
    const percent = await promotion('PCT', { conditions: minimum('0'),
      actions: [{ code: 'order_percentage_discount', arguments: [{ name: 'discount', value: '10' }] }] });
    const flat = await promotion('FLAT', { actions: fixed('500') });
    expect(percent.priorityScore).toBeGreaterThan(flat.priorityScore);
    const totals = [];
    for (const codes of [['PCT', 'FLAT'], ['FLAT', 'PCT']]) {
      const { command } = await sale(codes, [mug(), beans()]);
      const { order } = await recorded(command);
      expect(order.couponCodes).toEqual(codes);
      expect(new Set(order.promotions.map(p => p.id))).toEqual(new Set([flat.id, percent.id]));
      totals.push(order.totalWithTax);
    }
    expect(totals[0]).toBe(totals[1]);
  });

  it('C5: discountMinor still counts only the till line discount', async () => {
    const { command } = await sale(['TEN'], [{ ...mug(), discountMinor: 100 }]);
    const { order, result } = await recorded(command);
    expect(order.surcharges.filter(s => s.sku === 'TALLY-DISCOUNT').map(s => s.listPrice)).toEqual([-command.payload.discountMinor!]);
    expect(result.warnings?.filter(w => w.code === 'figures_mismatch') ?? []).toEqual([]);
  });

  it('C6: a coupon beside a custom line and shipping', async () => {
    const { command } = await sale(['TEN'], [mug(), gift]);
    const { payload } = command;
    payload.shipping = [{ clientShippingId: 'delivery', name: 'Delivery', amountMinor: 500, taxStatus: 'none', taxMinor: 0 }];
    payload.totalMinor += 500;
    payload.payments[0].amountMinor = payload.display!.totalMinor = payload.totalMinor;
    payload.display!.shipping = [{ clientShippingId: 'delivery', amountMinor: 500 }];
    const { order } = await recorded(command);
    expect(order.lines.some(line => line.customFields.tallyCustomName === gift.custom.name)).toBe(true);
    expect(order.shippingLines[0].priceWithTax).toBe(500);
    expect(order.couponCodes).toEqual(['TEN']);
  });

  it('C7: the automatic promotion reaches neither the saved order nor its lines', async () => {
    const automatic = await promotion(null, { conditions: minimum('0'), actions: percentage('50') });
    try {
      const { command } = await sale(['TEN']);
      const { order } = await recorded(command);
      expect(order.promotions.map(p => p.id)).toEqual([ten.id]);
      expect(order.lines.flatMap(line => line.adjustments.map(a => a.adjustmentSource))).toEqual([ten.getSourceId()]);
    } finally {
      await change(automatic, { enabled: false });
    }
  });

  it('C8: no codes leaves the original total and no promotions', async () => {
    const command = orderCommand([beans(), mug()]);
    Object.assign(command, { version: 15 });
    const { order } = await recorded(command);
    expect(order.promotions).toEqual([]);
    expect(order.couponCodes).toEqual([]);
    expect(order.lines.flatMap(line => line.adjustments)).toEqual([]);
    expect(order.surcharges).toEqual([]);
  });

  it.each([9, 15])('C9: v%i checks both line sums and prices by variant then payload position', async version => {
    const { command, coupons } = await sale(['TEN'], [beans(), mug(), { ...mug(), unitPriceMinor: 800 }], version);
    for (const field of ['discountMinor', 'discountTaxMinor'] as const) {
      coupons[0].lines![0][field]++;
      expect((await refused(command, 'invalid_payload')).message).toContain(`coupons[0].${field}`);
      coupons[0].lines![0][field]--;
    }
    const [a, b, c] = command.payload.lines.map(line => line.clientLineId);
    let finalOrder: Array<string | null | undefined> = [];
    recipe.testObserver = async (stage, _ctx, order) => {
      // Equal timestamps leave the order of two copies of a variant unspecified on reload.
      if (stage === 'setShippingMethod') order.lines.sort((x, y) =>
        [a, c, b].indexOf(x.customFields.tallyClientLineId!) - [a, c, b].indexOf(y.customFields.tallyClientLineId!));
      if (stage === 'finalPass') finalOrder = order.lines.map(line => line.customFields.tallyClientLineId);
    };
    try {
      await recorded(command);
      expect(finalOrder).toEqual([b, c, a]);
    } finally {
      recipe.testObserver = undefined;
    }
  });

  it('R1: disabling a priced code rolls everything back, and a new command after re-enabling records it', async () => {
    const p = await promotion('DISABLE');
    const { command } = await sale(['disable']);
    const before = await stock();
    expect(before.length).toBeGreaterThan(0);
    await change(p, { enabled: false });
    expect((await refused(command, 'coupon_invalid')).data).toEqual({ couponCode: 'disable', storeCode: 'COUPON_CODE_INVALID_ERROR' });
    expect(await stock()).toEqual(before);
    await change(p, { enabled: true });
    expect((await recorded({ ...command, id: randomUUID() })).order.couponCodes).toEqual(['DISABLE']);
  });

  it('R2: changed percentages report every mismatching coupon with both amounts', async () => {
    const first = await promotion('FIRST'), second = await promotion('SECOND');
    const codes = ['first', 'SECOND'];
    const { command, coupons } = await sale(codes);
    await change(first, { actions: percentage('20') });
    await change(second, { actions: percentage('15') });
    const current = await sale(codes);
    const fields = coupons.map((coupon, i) => ({
      field: `coupon:${coupon.code}`, tillMinor: coupon.discountMinor, serverMinor: current.coupons[i].discountMinor,
    }));
    expect((await refused(command, 'total_mismatch')).data).toEqual({ fields });
  });

  it('R3: even one unit off on exclusive lines is a mismatch', async () => {
    const { command, coupons } = await sale(['ten']);
    const serverMinor = coupons[0].discountMinor;
    coupons[0].discountMinor++;
    expect((await refused(command, 'total_mismatch')).data).toEqual({
      fields: [{ field: 'coupon:ten', tillMinor: serverMinor + 1, serverMinor }],
    });
  });

  it('R3: even one unit off on inclusive lines is a mismatch when tax is rounded per line', async () => {
    const { command, coupons } = await sale(['ten'], [mug()], 6, true);
    expect(coupons[0].discountTaxMinor).toBeGreaterThan(0);
    const serverMinor = coupons[0].discountMinor + coupons[0].discountTaxMinor;
    coupons[0].discountMinor++;
    expect((await refused(command, 'total_mismatch')).data).toEqual({
      fields: [{ field: 'coupon:ten', tillMinor: serverMinor + 1, serverMinor }],
    });
  });

  it("R4: an unmet minimum means the code doesn't apply", async () => {
    const p = await promotion('MIN', { conditions: minimum('1') });
    const { command } = await sale(['min']);
    await change(p, { conditions: minimum('10000') });
    expect(await refused(command, 'coupon_invalid')).toMatchObject({
      message: "Coupon min doesn't apply to this sale", data: { couponCode: 'min', storeCode: "doesn't-apply" },
    });
  });

  it('R5: per-customer usage limits exclude the shared walk-in', async () => {
    const p = await promotion('MINE', { perCustomerUsageLimit: 1 });
    const { createCustomer } = await adminClient.query(parse(`mutation Customer($input: CreateCustomerInput!) {
      createCustomer(input: $input) { ... on Customer { id } }
    }`), { input: { firstName: 'Coupon', lastName: 'Owner', emailAddress: 'owner@example.com' } });
    expect(createCustomer.id).toBeTruthy();
    const first = await sale(['MINE'], [mug()], 6, false, createCustomer.id);
    const second = await sale(['MINE'], [mug()], 6, false, createCustomer.id);
    await recorded(first.command);
    expect((await refused(second.command, 'coupon_invalid')).data).toEqual({ couponCode: 'MINE', storeCode: 'COUPON_CODE_LIMIT_ERROR' });
    await recorded((await sale(['MINE'])).command);
    await recorded((await sale(['MINE'])).command);
    expect(await uses(p)).toBe(3);
  });

  async function overlap(first: Sale, second: Sale, service: OrderCreateService, runAt: typeof run) {
    let entered!: () => void, release!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    let isolation: string | undefined;
    service.testObserver = async (stage, ctx, order) => {
      if (stage === 'addItemToOrder' && order.customFields.tallyClientOrderId === first.payload.clientOrderId) {
        isolation = (await connection.getRepository(ctx, TallyCommand).query('SHOW transaction_isolation'))[0].transaction_isolation;
        entered();
        await released;
      }
    };
    const a = runAt(first);
    let b: ReturnType<typeof runAt>;
    let waiting = false;
    try {
      await Promise.race([reached, a.then(result => { throw new Error(JSON.stringify(result)); })]);
      b = runAt(second);
      const start = performance.now();
      while (performance.now() - start < 3000) {
        const rows = await connection.rawConnection.query(`SELECT query FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND state = 'active'
            AND query ILIKE '%promotion%FOR UPDATE%'`);
        if (rows.length) { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    } finally {
      release();
      service.testObserver = undefined;
    }
    const [winner, loser] = await Promise.all([a, b]);
    return { winner, loser, waiting, isolation };
  }

  it.each(['R6', 'R7'])('%s: one use across overlapping tills, then R7 resends with a till discount', async row => {
    const p = await promotion(row, { usageLimit: 1 });
    // R6: the till that takes the lock sends another letter case, so the promotion lookup must ignore case.
    const first = await sale([row === 'R6' ? row.toLowerCase() : row]), second = await sale([row]);
    first.command.deviceId = 'till-1';
    second.command.deviceId = 'till-2';
    // Use distinct customers so even a first walk-in sale cannot serialise these transactions by email.
    first.command.payload.customer = { email: `${row}-a@example.com` };
    second.command.payload.customer = { email: `${row}-b@example.com` };
    const { winner, loser, waiting } = await overlap(first.command, second.command, recipe, run);
    expect(waiting).toBe(true);
    expect(winner.status).toBe('applied');
    expect(loser).toMatchObject({ status: 'rejected', error: { code: 'coupon_invalid',
      data: { couponCode: row, storeCode: 'COUPON_CODE_LIMIT_ERROR' } } });
    await kept(second.command);
    expect(await uses(p)).toBe(1);
    if (row === 'R7') {
      const { command, coupons } = second;
      const { payload } = command;
      const total = payload.totalMinor;
      const discountMinor = coupons[0].discountMinor;
      Reflect.deleteProperty(payload, 'coupons');
      Reflect.deleteProperty(payload.display!, 'coupons');
      payload.lines[0].discountMinor = payload.discountMinor = discountMinor;
      payload.display!.lines[0].discounts.push({ discountId: 'manual', amountMinor: discountMinor });
      const { order } = await recorded({ ...command, id: randomUUID() });
      expect(order.totalWithTax).toBe(total);
      expect(order.promotions).toEqual([]);
      expect(order.couponCodes).toEqual([]);
      expect(order.surcharges.map(s => [s.sku, s.listPrice])).toEqual([['TALLY-DISCOUNT', -discountMinor]]);
      expect(await uses(p)).toBe(1);
    }
  });

  it.each([
    ['R9', 'repeatable read', 'repeatable read'],
    ['R10', 'serializable', 'serializable'],
    ['R11', 'repeatable read', 'read committed'],
    ['R12', 'serializable', 'read committed'],
  ])('%s: one use across overlapping tills at %s, the first till at %s (#1221)', async (row, defaultIsolation, firstIsolation) => {
    const p = await promotion(row, { usageLimit: 1 });
    // Different products keep a shared stock row lock from masking a double use.
    const { command: first } = await sale([row], [mug()]);
    const { command: second } = await sale([row], [beans()]);
    first.deviceId = 'till-1';
    second.deviceId = 'till-2';
    first.payload.customer = { email: `${row}-a@example.com` };
    second.payload.customer = { email: `${row}-b@example.com` };
    const { app } = await bootstrapSecondInstance(connection.rawConnection.options.database as string, {
      dbConnectionOptions: { extra: { options: `-c default_transaction_isolation=${defaultIsolation.replace(' ', '\\ ')}` } },
    });
    instances.push(app);
    expect((await app.get(TransactionalConnection).rawConnection.query('SHOW default_transaction_isolation'))[0])
      .toEqual({ default_transaction_isolation: defaultIsolation });
    const service = app.get(OrderCreateService);
    const resends: Array<{ id: string; code: string }> = [];
    const runAt: typeof run = async command => {
      const ctx = markTallyRoute(await app.get(RequestContextService).create({ apiType: 'custom' }));
      try {
        return await service.create(ctx, command);
      } catch (error) {
        if (!(error instanceof TransientCommandError) || error.cause == null) throw error;
        const cause = error.cause as { driverError?: { code?: string }; code?: string };
        const code = cause.driverError?.code ?? cause.code;
        if (code !== '40001') throw error;
        resends.push({ id: command.id, code });
        return service.create(ctx, command);
      }
    };
    const updates: unknown[] = [];
    const subscribers = connection.rawConnection.subscribers;
    const subscriber: typeof subscribers[number] = {
      listenTo: () => Promotion,
      beforeUpdate: event => { updates.push(event.entity); },
    };
    app.get(TransactionalConnection).rawConnection.subscribers.push(subscriber);
    subscribers.push(subscriber);
    let result: Awaited<ReturnType<typeof overlap>>;
    try {
      result = firstIsolation === 'read committed'
        ? await overlap(first, second, recipe, command => command.id === first.id ? run(command) : runAt(command))
        : await overlap(first, second, service, runAt);
    } finally {
      subscribers.splice(subscribers.indexOf(subscriber), 1);
    }
    const { winner, loser, waiting, isolation } = result;
    expect(await uses(p)).toBe(1);
    expect(isolation).toBe(firstIsolation);
    expect(resends).toEqual([{ id: second.id, code: '40001' }]);
    expect((await connection.getRepository(ctx, Promotion).findOneByOrFail({ id: p.id })).updatedAt).toEqual(p.updatedAt);
    expect(waiting).toBe(true);
    expect(winner.status).toBe('applied');
    expect(loser).toMatchObject({ status: 'rejected', error: { code: 'coupon_invalid',
      data: { couponCode: row, storeCode: 'COUPON_CODE_LIMIT_ERROR' } } });
    await kept(second);
    expect(updates).toEqual([]);
  });

  describe('#1257: a sale uses only a coupon whose promotion it has locked', () => {
    // Makes an administrator's change, committed, between the next sale's promotion lock and its coupon lookup.
    function inGap(adminChange: () => Promise<unknown>) {
      const codes = server.app.get(CouponCodesService);
      const lock = codes.lockPromotions;
      return vi.spyOn(codes, 'lockPromotions').mockImplementationOnce(async function (this: CouponCodesService, ...args) {
        const locked = await lock.apply(this, args);
        await adminChange();
        return locked;
      });
    }

    it.each<[string, string, (off: Promotion) => Promise<Promotion>]>([
      ['A1', 'switched on', async off => { await change(off, { enabled: true }); return off; }],
      ['A2', 'created', off => promotion(off.couponCode)],
    ])('%s: a promotion %s in the gap is a 503, and the resend records the coupon', async (code, _change, adminChange) => {
      const off = await promotion(code);
      const { command } = await sale([code]);
      await change(off, { enabled: false });
      const before = await stock();
      let used = off;
      const spy = inGap(async () => { used = await adminChange(off); });
      let outcome: unknown;
      try {
        outcome = await run(command).catch((error: unknown) => error);
      } finally {
        spy.mockRestore();
      }
      expect(await uses(used)).toBe(0);
      expect(outcome).toBeInstanceOf(TransientCommandError);
      expect(outcome).toMatchObject({ commandId: command.id, kind: 'unclassified', cause: { code: 'coupon_changed' } });
      await unstored(command);
      expect(await stock()).toEqual(before);
      const { order } = await recorded(command);
      expect(order.couponCodes).toEqual([code]);
      expect(order.promotions.map(p => p.id)).toEqual([used.id]);
    });

    it('A3: a code moved to another promotion between the lock\'s lookup and its lock is a 503, and the resend records it', async () => {
      const from = await promotion('A3');
      const { command } = await sale(['A3']);
      const before = await stock();
      let to = from;
      // Once the sale holds the old promotion's lock, its code cannot change. So the code moves just before the lock.
      const codes = server.app.get(CouponCodesService) as unknown as { matchingPromotions(...args: unknown[]): Promise<Promotion[]> };
      const lookup = codes.matchingPromotions;
      const spy = vi.spyOn(codes, 'matchingPromotions').mockImplementationOnce(async (...args) => {
        const found = await lookup.apply(codes, args);
        await change(from, { couponCode: 'A3-OLD' });
        to = await promotion('A3');
        return found;
      });
      let outcome: unknown;
      try {
        outcome = await run(command).catch((error: unknown) => error);
      } finally {
        spy.mockRestore();
      }
      expect(await uses(to)).toBe(0);
      expect(outcome).toBeInstanceOf(TransientCommandError);
      expect(outcome).toMatchObject({ commandId: command.id, kind: 'unclassified', cause: { code: 'coupon_changed' } });
      await unstored(command);
      expect(await stock()).toEqual(before);
      const { order } = await recorded(command);
      expect(order.promotions.map(p => p.id)).toEqual([to.id]);
    });

    it('B: two sales cannot both take the last use of a promotion switched on in the gap', async () => {
      const p = await promotion('B1257', { usageLimit: 1 });
      // Different products and customers, so no other lock makes one sale wait for the other.
      const { command: first } = await sale(['B1257'], [mug()]);
      const { command: second } = await sale(['B1257'], [beans()]);
      first.payload.customer = { email: 'b1257-a@example.com' };
      second.payload.customer = { email: 'b1257-b@example.com' };
      await change(p, { enabled: false });
      const spy = inGap(() => change(p, { enabled: true }));
      let entered!: () => void, release!: () => void;
      const reached = new Promise<void>(resolve => { entered = resolve; });
      const released = new Promise<void>(resolve => { release = resolve; });
      recipe.testObserver = async (stage, _ctx, order) => {
        if (stage !== 'addItemToOrder' || order.customFields.tallyClientOrderId !== first.payload.clientOrderId) return;
        entered();
        await released;
      };
      const attempt = (command: Sale) => run(command).catch((error: unknown) => {
        if (error instanceof TransientCommandError) return error;
        throw error;
      });
      const a = attempt(first);
      let b: Awaited<typeof a>;
      try {
        // A refused first sale settles before the hold.
        await Promise.race([reached, a]);
        b = await attempt(second);
      } finally {
        release();
        recipe.testObserver = undefined;
        spy.mockRestore();
      }
      const results: Array<{ command: Sale; result: Awaited<ReturnType<typeof run>> }> = [];
      for (const [command, outcome] of [[first, await a], [second, b]] as const) {
        results.push({ command, result: outcome instanceof TransientCommandError ? await run(command) : outcome });
      }
      expect(await uses(p)).toBe(1);
      expect(results.filter(({ result }) => result.status === 'applied')).toHaveLength(1);
      const loser = results.find(({ result }) => result.status !== 'applied')!;
      expect(loser.result).toMatchObject({ status: 'rejected', error: { code: 'coupon_invalid',
        data: { couponCode: 'B1257', storeCode: 'COUPON_CODE_LIMIT_ERROR' } } });
      await kept(loser.command);
    });
  });

  it('R8: malformed coupons, allocations and display rows are invalid_payload over HTTP and never stored', async () => {
    const { command, coupons, displayCoupons } = await sale(['TEN'], [mug(), beans()], 9);
    const coupon = coupons[0], line = coupon.lines![0], display = displayCoupons[0];
    const bad = async (value: unknown, path: string, shown: unknown = displayCoupons) => {
      Object.assign(command.payload, { coupons: value });
      Object.assign(command.payload.display!, { coupons: shown });
      expect((await refused(command, 'invalid_payload')).message).toContain(path + ':');
    };
    for (const value of [null, {}, 'TEN', Array(11).fill(coupon)]) await bad(value, 'coupons');
    for (const value of [null, [], 1]) await bad([value], 'coupons[0]');
    for (const code of [undefined, '', 1, 'a'.repeat(256)]) await bad([{ ...coupon, code }], 'coupons[0].code');
    await bad([coupon, { ...coupon, code: 'ten' }], 'coupons[1].code');
    for (const couponId of [undefined, '', 1, 'a'.repeat(65)]) await bad([{ ...coupon, couponId }], 'coupons[0].couponId');
    for (const field of ['discountMinor', 'discountTaxMinor']) {
      for (const value of [undefined, null, {}, '5', -1, 0.1, 2147483648]) {
        await bad([{ ...coupon, [field]: value }], `coupons[0].${field}`);
        await bad([{ ...coupon, lines: [{ ...line, [field]: value }] }], `coupons[0].lines[0].${field}`);
      }
    }
    for (const lines of [null, {}, [line, line, line]]) await bad([{ ...coupon, lines }], 'coupons[0].lines');
    for (const value of [null, [], 1]) await bad([{ ...coupon, lines: [value] }], 'coupons[0].lines[0]');
    for (const clientLineId of [undefined, 1, 'unknown']) {
      await bad([{ ...coupon, lines: [{ ...line, clientLineId }] }], 'coupons[0].lines[0].clientLineId');
    }
    await bad([{ ...coupon, lines: [line, line] }], 'coupons[0].lines[1].clientLineId');
    await bad([{ ...coupon, lines: [{ ...line, extra: 1 }] }], 'coupons[0].lines[0].extra');
    for (const value of [null, {}]) await bad(coupons, 'display.coupons', value);
    for (const value of [null, [], 1]) await bad(coupons, 'display.coupons[0]', [value]);
    for (const code of [undefined, 1, 'ten', 'unknown']) await bad(coupons, 'display.coupons[0].code', [{ ...display, code }]);
    await bad(coupons, 'display.coupons[1].code', [display, display]);
    for (const amountMinor of [undefined, '1', -1, 0.1, Number.MAX_SAFE_INTEGER + 1]) {
      await bad(coupons, 'display.coupons[0].amountMinor', [{ ...display, amountMinor }]);
    }
    await bad(coupons, 'display.coupons[0].extra', [{ ...display, extra: 1 }]);
  });

  it('F1: refunding one unit returns its prorated price and keeps the coupon used', async () => {
    const p = await promotion('RETURN', { usageLimit: 1, actions: fixed('200') });
    const { command } = await sale(['RETURN'], [{ ...mug(), quantity: 2 }]);
    const { order } = await recorded(command);
    const totalMinor = command.payload.totalMinor / 2;
    expect(order.lines[0].proratedLinePriceWithTax / 2).toBe(totalMinor);
    expect(await uses(p)).toBe(1);
    const session = { registerId: randomUUID(), sessionId: randomUUID() };
    const createdAt = new Date().toISOString();
    const envelope = { version: 1, deviceId: 'refund-till', createdAt, attempt: 1 };
    expect(await submit({ ...envelope, id: randomUUID(), type: 'register.session.open',
      payload: { ...session, openedAt: createdAt, countedFloatMinor: 0 } })).toMatchObject({ status: 'applied' });
    expect(await submit({ ...envelope, id: randomUUID(), type: 'order.refund', payload: {
      ...session, createdAt, clientRefundId: randomUUID(), orderId: encode(order.id), cashierRef: 'refund-cashier',
      lines: [{ orderLineId: encode(order.lines[0].id), quantity: 1, restock: true }],
      totalMinor, shippingMinor: 0, adjustmentMinor: 0, destination: 'original_method', reason: 'Returned at till',
    } })).toMatchObject({ status: 'applied', refund: { totalMinor } });
    const after = await connection.getRepository(ctx, Order).findOneOrFail({
      where: { id: order.id }, relations: ['payments', 'payments.refunds'],
    });
    expect(after.payments.flatMap(payment => payment.refunds.map(refund => refund.total))).toEqual([totalMinor]);
    expect(await uses(p)).toBe(1);
    expect(await server.app.get(PromotionService).validateCouponCode(ctx, 'RETURN')).toMatchObject({ errorCode: 'COUPON_CODE_LIMIT_ERROR' });
  });

  // #1419: a discount's name, on new sales and on those plugin 0.15.0 to 0.20.0 stored without it.
  const discounts = 'discounts { adjustmentSource description amount amountWithTax }';
  const orderFields = `id totalWithTax ${discounts} lines { id discountedLinePriceWithTax proratedLinePriceWithTax ${discounts} }`;
  type Read = { id: string; totalWithTax: number; discounts: Array<{ adjustmentSource: string; description: string; amount: number }>; lines: Read[] };
  const read = async (order: Order): Promise<Read> => (await adminClient.query(
    parse(`query Read($id: ID!) { order(id: $id) { ${orderFields} } }`), { id: encode(order.id) })).order;
  // Every discount's name, by promotion: the order's own, then each line's.
  const names = ({ discounts: own, lines }: Pick<Read, 'discounts' | 'lines'>) =>
    [own, ...lines.map(line => line.discounts)].map(list => Object.fromEntries(list.map(d => [d.adjustmentSource, d.description])));
  const stored = (order: Order): Promise<Array<{ id: number; adjustments: string }>> => connection.rawConnection.query(
    'SELECT "id", "adjustments" FROM "order_line" WHERE "orderId" = $1 ORDER BY "id"', [order.id]);
  async function makeOld(order: Order) {
    for (const { id, adjustments } of await stored(order)) {
      const old = JSON.parse(adjustments).map(({ description: _, ...rest }: Record<string, unknown>) => rest);
      await connection.rawConnection.query('UPDATE "order_line" SET "adjustments" = $1 WHERE "id" = $2', [JSON.stringify(old), id]);
    }
    const rows = (await stored(order)).map(row => JSON.parse(row.adjustments));
    for (const row of rows) {
      expect(row.length).toBeGreaterThan(0);
      for (const adjustment of row) expect(Object.keys(adjustment).sort()).toEqual(['adjustmentSource', 'amount', 'data', 'type']);
    }
  }

  it('D1: a new coupon sale stores the name of its promotion on every discounted line', async () => {
    const p = await promotion('NEWNAME'), name = 'CPN-2b NEWNAME';
    const { order } = await recorded((await sale(['NEWNAME'], [mug(), beans()])).command);
    const rows = await stored(order);
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(JSON.parse(row.adjustments)).toEqual([expect.objectContaining({ adjustmentSource: p.getSourceId(), description: name })]);
    expect(names(await read(order))).toEqual(Array(3).fill({ [p.getSourceId()]: name }));
  });

  it('D2: two codes on one new sale each carry their own name, at the same amounts', async () => {
    const item = await promotion('ITEMNAME'), whole = await promotion('ORDERNAME', { actions: fixed('200') });
    const { order } = await recorded((await sale(['ITEMNAME', 'ORDERNAME'], [mug(), beans()])).command);
    const answer = await read(order);
    const both = { [item.getSourceId()]: 'CPN-2b ITEMNAME', [whole.getSourceId()]: 'CPN-2b ORDERNAME' };
    expect(names(answer)).toEqual([both, both, both]);
    const rows = await stored(order);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const adjustments: Array<{ adjustmentSource: string; description: string }> = JSON.parse(row.adjustments);
      expect(Object.fromEntries(adjustments.map(d => [d.adjustmentSource, d.description]))).toEqual(both);
    }
    // 10 % of 3000, then 200 off; 25 % tax on 2500.
    expect(Object.fromEntries(answer.discounts.map(d => [d.adjustmentSource, d.amount]))).toEqual({ [item.getSourceId()]: -300, [whole.getSourceId()]: -200 });
    expect(answer.totalWithTax).toBe(3125);
  });

  it('D3: an old sale answers the name of its promotion at the same figures, alone and in a list, and stays as stored', async () => {
    const p = await promotion('OLDNAME', { actions: fixed('101') });
    const { order } = await recorded((await sale(['OLDNAME'], [mug(), beans()])).command);
    const plain = [(await recorded(orderCommand([mug()]))).order, (await recorded(orderCommand([mug()]))).order];
    const before = await read(order);
    await makeOld(order);
    const raw = await stored(order);

    const after = await read(order);
    expect(names(after)).toEqual(Array(3).fill({ [p.getSourceId()]: 'CPN-2b OLDNAME' }));
    expect(after).toEqual(before);
    const { orders } = await adminClient.query(parse(`query List($ids: [String!]) {
      orders(options: { filter: { id: { in: $ids } }, sort: { id: ASC } }) { items { ${orderFields} } }
    }`), { ids: [order, ...plain].map(({ id }) => encode(id)) });
    // The list gives an order's lines in no fixed order.
    const byLine = (o: Read) => ({ ...o, lines: [...o.lines].sort((a, b) => a.id.localeCompare(b.id)) });
    expect(orders.items.map(byLine)).toEqual([before, ...await Promise.all(plain.map(read))].map(byLine));
    expect(await stored(order)).toEqual(raw);
  });

  it('D4: an old sale whose promotion was deleted in Vendure still answers its name', async () => {
    const p = await promotion('GONE');
    const { order } = await recorded((await sale(['GONE'])).command);
    await makeOld(order);
    const { deletePromotion } = await adminClient.query(parse('mutation Delete($id: ID!) { deletePromotion(id: $id) { result } }'), { id: encode(p.id) });
    expect(deletePromotion.result).toBe('DELETED');
    expect((await connection.getRepository(ctx, Promotion).findOneByOrFail({ id: p.id })).deletedAt).toBeInstanceOf(Date);
    expect(names(await read(order))).toEqual(Array(2).fill({ [p.getSourceId()]: 'CPN-2b GONE' }));
  });

  it('D5: an old sale whose promotion has no name answers the coupon code as the promotion has it', async () => {
    const p = await promotion('NoName');
    const { order } = await recorded((await sale(['noname'])).command);
    await makeOld(order);
    await connection.rawConnection.query('DELETE FROM "promotion_translation" WHERE "baseId" = $1', [p.id]);
    expect((await connection.getRepository(ctx, Promotion).findOneByOrFail({ id: p.id })).translations).toEqual([]);
    expect(names(await read(order))).toEqual(Array(2).fill({ [p.getSourceId()]: 'NoName' }));
  });

  it('D6: an anonymous shopper reads the name on a fresh old sale through the Shop API', async () => {
    const p = await promotion('SHOPNAME');
    const { command } = await sale(['SHOPNAME']);
    command.createdAt = command.payload.createdAt = new Date().toISOString();
    const { order } = await recorded(command);
    await makeOld(order);
    await shopClient.asAnonymousUser();
    const { orderByCode } = await shopClient.query(parse(`query Order($code: String!) {
      orderByCode(code: $code) { ${discounts} lines { ${discounts} } }
    }`), { code: order.code });
    expect(names(orderByCode)).toEqual(Array(2).fill({ [p.getSourceId()]: 'CPN-2b SHOPNAME' }));
  });

  it('D7: a stored name is answered as it is after the promotion was renamed', async () => {
    const p = await promotion('RENAMED');
    const { order } = await recorded((await sale(['RENAMED'])).command);
    await change(p, { translations: [{ languageCode: 'en', name: 'A new name', description: '' }] });
    expect((await connection.getRepository(ctx, Promotion).findOneByOrFail({ id: p.id })).translations).toMatchObject([{ name: 'A new name' }]);
    expect(names(await read(order))).toEqual(Array(2).fill({ [p.getSourceId()]: 'CPN-2b RENAMED' }));
  });

  it('D8: a stored empty name is answered as it is', async () => {
    const p = await promotion('EMPTYNAME');
    const { order } = await recorded((await sale(['EMPTYNAME'])).command);
    for (const { id, adjustments } of await stored(order)) {
      const empty = JSON.parse(adjustments).map((d: Record<string, unknown>) => ({ ...d, description: '' }));
      await connection.rawConnection.query('UPDATE "order_line" SET "adjustments" = $1 WHERE "id" = $2', [JSON.stringify(empty), id]);
    }
    expect(names(await read(order))).toEqual(Array(2).fill({ [p.getSourceId()]: '' }));
  });
});
