import { randomUUID } from 'node:crypto';
import { ConfigService, CustomerService, Order, OrderService, RequestContextService, TransactionalConnection, User, dummyPaymentHandler } from '@vendure/core';
import { OrderHistoryEntry } from '@vendure/core/dist/entity/history-entry/order-history-entry.entity';
import { parse } from 'graphql';
import { afterAll, assert, beforeAll, describe, expect, it } from 'vitest';
import { TallyCommand } from '../src';
import { SHOP_CANCEL_REASON, SHOP_REFUND_REASON } from '../src/api/shop-api';
import { channelCustomFields, orderCustomFields, orderLineCustomFields } from '../src/config/custom-fields';
import { markTallyRoute } from '../src/config/strategies';
import { OrderCreateService } from '../src/service/order-create.service';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';
import { createStorefrontMethods, guestOrder } from './shop';

describe('POS order custom field visibility', () => {
  const environment = createPluginTestEnvironment({ paymentOptions: { paymentMethodHandlers: [dummyPaymentHandler] } });
  const { server, adminClient, shopClient, variantIds, run } = environment;
  let orderId: string;
  let code: string;
  let clientOrderId: string;

  let till: Awaited<ReturnType<typeof setupTill>>;
  let storefront: Awaited<ReturnType<typeof createStorefrontMethods>>;
  beforeAll(async () => {
    await environment.init();
    till = await setupTill();
    storefront = await createStorefrontMethods(adminClient);
  });
  afterAll(() => server.destroy());

  it('P1: every tally channel, order and order-line field is private', () => {
    expect(channelCustomFields).toHaveLength(3);
    expect(orderCustomFields).toHaveLength(14);
    expect(orderLineCustomFields).toHaveLength(5);
    for (const field of [...channelCustomFields, ...orderCustomFields, ...orderLineCustomFields]) {
      expect(field.name).toMatch(/^tally/);
      expect(field.public).toBe(false);
    }
    const counts: Record<string, number> = {};
    for (const [entity, fields] of Object.entries(server.app.get(ConfigService).customFields)) {
      for (const field of fields.filter(field => /^tally/i.test(field.name))) {
        expect(field.public, `${entity}.${field.name}`).toBe(false);
        counts[entity] = (counts[entity] ?? 0) + 1;
      }
    }
    expect(counts).toEqual({ Channel: 3, Order: 14, OrderLine: 5 });
  });

  it('P2: an anonymous shopper can read a fresh POS order but not its custom fields', async () => {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }]);
    command.createdAt = new Date().toISOString();
    command.payload.createdAt = command.createdAt;
    clientOrderId = command.payload.clientOrderId;
    const result = await run(command);
    expect(result.status).toBe('applied');
    orderId = result.serverRefs!.orderId;
    const { order } = await adminClient.query<{ order: { code: string } }>(
      parse('query Order($id: ID!) { order(id: $id) { code } }'), { id: orderId });
    code = order.code;

    await shopClient.asAnonymousUser();
    const { orderByCode } = await shopClient.query(parse(`query Order($code: String!) {
      orderByCode(code: $code) { code customFields lines { customFields } }
    }`), { code });
    expect(orderByCode.code).toBe(code);
    expect(orderByCode.customFields).toBeNull();
    expect(orderByCode.lines).toHaveLength(1);
    for (const line of orderByCode.lines) expect(line.customFields).toBeNull();
  });

  it('P3: the Shop API rejects a tallySnapshot selection', async () => {
    await expect(shopClient.query(parse(`query Order($code: String!) {
      orderByCode(code: $code) { customFields { tallySnapshot } }
    }`), { code })).rejects.toThrow(/tallySnapshot|must not have a selection/);
  });

  it('P20: an anonymous shopper cannot read the receipt name, address and phone of the channel', async () => {
    const customFields = { tallyReceiptName: 'Corner Shop', tallyReceiptAddress: '12 Market Street', tallyReceiptPhone: '020 915 0100' };
    const { activeChannel: { id } } = await adminClient.query(parse('query { activeChannel { id } }'));
    const { updateChannel } = await adminClient.query(parse(`mutation Receipt($input: UpdateChannelInput!) { updateChannel(input: $input) {
      ... on Channel { customFields { tallyReceiptName tallyReceiptAddress tallyReceiptPhone } } } }`), { input: { id, customFields } });
    expect(updateChannel.customFields).toEqual(customFields);
    await shopClient.asAnonymousUser();
    const { activeChannel } = await shopClient.query(parse('query { activeChannel { code customFields } }'));
    expect(activeChannel).toEqual({ code: expect.any(String), customFields: null });
    await expect(shopClient.query(parse('query { activeChannel { customFields { tallyReceiptAddress } } }')))
      .rejects.toThrow(/tallyReceiptAddress|must not have a selection/);
  });

  it('P4: the Admin API can still select all tally fields', async () => {
    const { order } = await adminClient.query(parse(`query Order($id: ID!) {
      order(id: $id) {
        customFields { tallyClientOrderId tallySaleAt tallyRegisterId tallySessionId tallyCashierRef
          tallyPayments tallyShipping tallySnapshot tallyRejectedClientOrderId tallyRejected tallyTaxExemptReason tallyTaxExemptCertificateId }
        lines { customFields { tallyUnitPrice tallyClientLineId tallyPriceIncludesTax tallyCustomName tallyCustomSku } }
      }
    }`), { id: orderId });
    expect(order.customFields.tallyClientOrderId).toBe(clientOrderId);
    expect(order.customFields.tallySnapshot).toBeTypeOf('string');
    expect(() => JSON.parse(order.customFields.tallySnapshot)).not.toThrow();
    expect(order.lines[0].customFields.tallyUnitPrice).toBe(800);
  });

  async function setupTill() {
    const email = `${randomUUID()}@customer.example`;
    const password = 'p5-password';
    await adminClient.query(parse(`mutation Customer($email: String!, $password: String!) {
      createCustomer(input: { emailAddress: $email, firstName: "Shop", lastName: "Customer" }, password: $password) {
        ... on Customer { id } ... on ErrorResult { message }
      }
    }`), { email, password });
    expect(await shopClient.asUserWithCredentials(email, password)).toMatchObject({ identifier: email });
    const { customers } = await adminClient.query(parse(`query Customers($email: String!) {
      customers(options: { filter: { emailAddress: { eq: $email } } }) { items { id } }
    }`), { email });
    expect(customers.items).toHaveLength(1);
    const customerId: string = customers.items[0].id;

    const { activeChannel } = await adminClient.query(parse('query { activeChannel { id } }'));
    const { createRole } = await adminClient.query(parse(`mutation Role($input: CreateRoleInput!) {
      createRole(input: $input) { id }
    }`), { input: { code: `p5-${randomUUID()}`, description: 'Till refund', channelIds: [activeChannel.id],
      permissions: ['TallyPosSell', 'TallyPosRefund'] } });
    const tillEmail = `${randomUUID()}@till.example`;
    await adminClient.query(parse(`mutation Admin($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }`),
      { input: { emailAddress: tillEmail, password, firstName: 'Till', lastName: 'Refund', roleIds: [createRole.id] } });
    const base = await server.app.getUrl();
    const login = await fetch(`${base}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `mutation { login(username: "${tillEmail}", password: "${password}") { ... on CurrentUser { id } } }` }) });
    const token = login.headers.get('vendure-auth-token');
    expect(token).toBeTruthy();
    const session = { registerId: randomUUID(), sessionId: randomUUID() };
    async function post(type: string, payload: Record<string, unknown>, createdAt: string) {
      const command = { id: randomUUID(), type, version: 1, createdAt, deviceId: 'p5-till', attempt: 1, payload };
      const response = await fetch(`${base}/tally/v1/commands`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ commands: [command] }) });
      expect(response.status).toBe(200);
      expect((await response.json()).results[0]).toMatchObject({ status: 'applied' });
    }
    const openedAt = new Date().toISOString();
    await post('register.session.open', { ...session, openedAt, countedFloatMinor: 0 }, openedAt);
    return { email, password, customerId, session, post };
  }

  function freshSale() {
    const sale = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }]);
    sale.createdAt = new Date().toISOString();
    sale.payload.createdAt = sale.createdAt;
    sale.payload.cashierRef = `p5-cashier-${randomUUID()}`;
    Object.assign(sale.payload, till.session);
    return sale;
  }

  const selection = `code state customFields
      customer { id emailAddress firstName lastName }
      lines { customFields productVariant { sku name } }
      surcharges { description sku }
      shippingLines { shippingMethod { code name description } }
      payments { method transactionId state metadata errorMessage refunds { method transactionId reason state metadata } }
      fulfillments { method trackingCode state }
      history { items { type data } }
      discounts { description }`;
  type ShopOrder = { code: string; customFields: unknown; lines: Array<{ customFields: unknown }>;
    payments: Array<{ refunds: Array<{ metadata: unknown; reason: string }> }>;
    history: { items: Array<{ type: string; data: Record<string, unknown> }> } };

  async function anonymousRead(code: string) {
    await shopClient.asAnonymousUser();
    return shopClient.query<{ orderByCode: ShopOrder }>(parse(`query Order($code: String!) {
      orderByCode(code: $code) { ${selection} }
    }`), { code });
  }

  async function customerRead(code: string) {
    const { email, password } = till;
    expect(await shopClient.asUserWithCredentials(email, password)).toMatchObject({ identifier: email });
    return shopClient.query<{ activeCustomer: { orders: { items: ShopOrder[] } } }>(parse(`query Orders($code: String!) {
      activeCustomer { orders(options: { filter: { code: { eq: $code } } }) { items { ${selection} } } }
    }`), { code });
  }

  it("P19: a POS order's exemption reason is not on the Shop API", async () => {
    const reason = { text: 'REASON-MARKER-7f3a', certificateId: 'CERT-MARKER-7f3a' };
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800, ratePpm: 0 }]);
    Object.assign(command, { version: 13, createdAt: new Date().toISOString() });
    Object.assign(command.payload, { createdAt: command.createdAt, taxExempt: true, taxExemptReason: reason });
    const { identifier } = server.app.get(ConfigService).authOptions.superadminCredentials;
    const user = await server.app.get(TransactionalConnection).rawConnection.getRepository(User).findOneOrFail({ where: { identifier }, relations: ['roles', 'roles.channels'] });
    const ctx = markTallyRoute(await server.app.get(RequestContextService).create({ apiType: 'custom', user }));
    const result = await server.app.get(OrderCreateService).create(ctx, command);
    expect(result.status).toBe('applied');
    const { order } = await adminClient.query(parse(`query Order($id: ID!) {
      order(id: $id) { code customFields { tallyTaxExemptReason tallyTaxExemptCertificateId } }
    }`), { id: result.serverRefs!.orderId });
    expect(order.customFields).toEqual({ tallyTaxExemptReason: reason.text, tallyTaxExemptCertificateId: reason.certificateId });
    const shop = await anonymousRead(order.code);
    expect(shop.orderByCode.code).toBe(order.code);
    for (const marker of Object.values(reason)) expect(JSON.stringify(shop)).not.toContain(marker);
    for (const field of ['tallyTaxExemptReason', 'tallyTaxExemptCertificateId']) {
      await expect(shopClient.query(parse(`query Order($code: String!) { orderByCode(code: $code) { customFields { ${field} } } }`),
        { code: order.code })).rejects.toThrow(new RegExp(`${field}|must not have a selection`));
    }
  });

  it('P5: no Shop API read of a refunded POS order returns till data, anonymous or as its customer', async () => {
    const { customerId, session, post } = till;
    const sale = freshSale();
    delete sale.payload.customer;
    const result = await run(sale);
    expect(result.status).toBe('applied');
    const id = result.serverRefs!.orderId;
    const customerNote = `p5-customer-note-${randomUUID()}`;
    await adminClient.query(parse(`mutation Customer($input: SetOrderCustomerInput!) {
      setOrderCustomer(input: $input) { id }
    }`), { input: { orderId: id, customerId, note: customerNote } });
    const { order } = await adminClient.query(parse(`query Order($id: ID!) { order(id: $id) {
      code customer { id } lines { id quantity } shippingWithTax
    } }`), { id });
    expect(order.customer?.id).toBe(customerId);
    const clientRefundId = randomUUID();
    const refundCashier = `p5-refunder-${randomUUID()}`;
    const reason = `p5-reason-${randomUUID()}`;
    const createdAt = new Date().toISOString();
    await post('order.refund', { clientRefundId, orderId: id, ...session, cashierRef: refundCashier, createdAt,
      lines: order.lines.map((line: { id: string; quantity: number }) => ({ orderLineId: line.id, quantity: line.quantity, restock: true })),
      shippingMinor: order.shippingWithTax, adjustmentMinor: 0, destination: 'original_method', reason,
      totalMinor: sale.payload.totalMinor }, createdAt);

    const privateNote = `p5-private-note-${randomUUID()}`;
    await adminClient.query(parse(`mutation Note($input: AddNoteToOrderInput!) { addNoteToOrder(input: $input) { id } }`),
      { input: { id, note: privateNote, isPublic: false } });
    function assertPrivate(response: unknown, read: ShopOrder, reader: string) {
      function walk(value: unknown, path: string) {
        if (value === null || typeof value !== 'object') return;
        for (const [key, child] of Object.entries(value)) {
          expect.soft(key, `${path}.${key}`).not.toMatch(/^tally/i);
          walk(child, `${path}.${key}`);
        }
      }
      walk(response, reader);
      const serialized = JSON.stringify(response);
      for (const secret of [sale.payload.cashierRef, refundCashier, session.registerId, session.sessionId, sale.payload.clientOrderId,
        clientRefundId, reason, customerNote, privateNote]) {
        expect.soft(serialized, reader).not.toContain(secret);
      }
      const refunds = read.payments.flatMap(payment => payment.refunds);
      expect(refunds).toHaveLength(1);
      for (const refund of refunds) {
        expect.soft(refund.metadata, reader).toEqual({});
        expect.soft(refund.reason, reader).toBe(SHOP_REFUND_REASON);
      }
      const transitions = read.history.items.filter(entry => entry.type === 'ORDER_REFUND_TRANSITION');
      expect(transitions.length).toBeGreaterThan(0);
      for (const entry of transitions) expect.soft(entry.data.reason, reader).toBe(SHOP_REFUND_REASON);
      const changes = read.history.items.filter(entry => entry.type === 'ORDER_CUSTOMER_UPDATED');
      expect(changes.length).toBeGreaterThan(0);
      for (const entry of changes) expect.soft(entry.data, reader).not.toHaveProperty('note');
      expect.soft(read.customFields, reader).toBeNull();
      for (const line of read.lines) expect.soft(line.customFields, reader).toBeNull();
    }
    const anonymous = await anonymousRead(order.code);
    expect(anonymous.orderByCode.code).toBe(order.code);
    assertPrivate(anonymous, anonymous.orderByCode, 'anonymous');
    const customer = await customerRead(order.code);
    expect(customer.activeCustomer.orders.items).toHaveLength(1);
    const [owned] = customer.activeCustomer.orders.items;
    expect(owned.code).toBe(order.code);
    assertPrivate(customer, owned, 'customer');

    const control = await adminClient.query(parse(`query Order($id: ID!) { order(id: $id) {
      customFields { tallyCashierRef tallyRegisterId } payments { refunds { metadata reason } } history { items { type data isPublic } }
    } }`), { id });
    expect(control.order.customFields).toEqual({ tallyCashierRef: sale.payload.cashierRef, tallyRegisterId: session.registerId });
    expect(control.order.payments[0].refunds[0].metadata).toMatchObject({ tallyClientRefundId: clientRefundId });
    expect(control.order.payments[0].refunds[0].reason).toBe(reason);
    expect(control.order.history.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'ORDER_REFUND_TRANSITION', data: expect.objectContaining({ reason }) }),
      expect.objectContaining({ type: 'ORDER_CUSTOMER_UPDATED', data: expect.objectContaining({ note: customerNote }) }),
      expect.objectContaining({ type: 'ORDER_NOTE', isPublic: false, data: { note: privateNote } }),
    ]));
  });

  it('P6: both Shop readers see a neutral rejection reason, including for legacy cancellations', async () => {
    const sale = freshSale();
    sale.payload.customer = { customerId: till.customerId };
    const result = await run(sale);
    expect(result.status).toBe('applied');
    const { orderId: id, displayId: code } = result.serverRefs!;
    expect(code).toEqual(expect.any(String));
    if (!code) throw new Error('no displayId');
    const db = server.app.get(TransactionalConnection).rawConnection;
    await db.getRepository(TallyCommand).update({ id: sale.id }, { status: 'needs_admin' });
    const note = `p6-admin-note-${randomUUID()}`;
    const { tallyResolveNeedsAdmin } = await adminClient.query(parse(`mutation Reject($commandId: String!, $note: String!) {
      tallyResolveNeedsAdmin(commandId: $commandId, resolution: rejected, note: $note) { id status }
    }`), { commandId: sale.id, note });
    expect(tallyResolveNeedsAdmin).toEqual({ id: sale.id, status: 'rejected' });

    function assertCancelled(response: unknown, order: ShopOrder, secret: string) {
      expect(JSON.stringify(response)).not.toContain(secret);
      expect(order.code).toBe(code);
      expect(order.history.items).toContainEqual(expect.objectContaining({ type: 'ORDER_CANCELLATION',
        data: expect.objectContaining({ reason: SHOP_CANCEL_REASON }) }));
    }
    const anonymous = await anonymousRead(code);
    assertCancelled(anonymous, anonymous.orderByCode, note);
    const customer = await customerRead(code);
    expect(customer.activeCustomer.orders.items).toHaveLength(1);
    assertCancelled(customer, customer.activeCustomer.orders.items[0], note);

    const { order } = await adminClient.query(parse(`query Order($id: ID!) { order(id: $id) { history { items { id type isPublic data } } } }`), { id });
    expect(order.history.items).toContainEqual(expect.objectContaining({ type: 'ORDER_NOTE', isPublic: false,
      data: { note: expect.stringContaining(note) } }));
    const cancellation = order.history.items.find((entry: { type: string }) => entry.type === 'ORDER_CANCELLATION');
    expect(cancellation.data.reason).toBe(SHOP_CANCEL_REASON);
    const legacy = `p6-legacy-${randomUUID()}`;
    const updated = await db.getRepository(OrderHistoryEntry).update(environment.decode(cancellation.id), { data: { ...cancellation.data, reason: legacy } });
    expect(updated.affected).toBe(1);
    const reread = await anonymousRead(code);
    assertCancelled(reread, reread.orderByCode, legacy);
  });

  async function adminRefundAndCancel(orderId: string, refundReason: string, cancelReason: string, amount?: number) {
    const { order } = await adminClient.query(parse(`query Order($id: ID!) {
      order(id: $id) { payments { id amount } }
    }`), { id: orderId });
    const [payment] = order.payments;
    const { refundOrder } = await adminClient.query(parse(`mutation Refund($input: RefundOrderInput!) {
      refundOrder(input: $input) { __typename ... on Refund { id total state } ... on ErrorResult { errorCode message } }
    }`), { input: { paymentId: payment.id, amount: amount ?? payment.amount, shipping: 0, adjustment: 0, reason: refundReason } });
    expect(refundOrder).toMatchObject({ __typename: 'Refund' });
    const { cancelOrder } = await adminClient.query(parse(`mutation Cancel($input: CancelOrderInput!) {
      cancelOrder(input: $input) { ... on Order { state } ... on ErrorResult { errorCode message } }
    }`), { input: { orderId, reason: cancelReason, cancelShipping: true } });
    expect(cancelOrder).toMatchObject({ state: 'Cancelled' });
  }

  it('P7: a storefront order keeps Vendure’s reasons on the Shop API', async () => {
    const { standardShippingId, dummyPaymentCode } = storefront;
    const shop = await guestOrder(shopClient, variantIds.mug[0], `p7-${randomUUID()}@customer.example`);
    await shop.setShipping(standardShippingId);
    await shop.arrangePayment();
    const paid = await shop.pay(dummyPaymentCode);
    expect(paid).toMatchObject({ state: 'PaymentSettled' });
    const refundReason = `p7-refund-${randomUUID()}`;
    const cancelReason = `p7-cancel-${randomUUID()}`;
    await adminRefundAndCancel(paid.id!, refundReason, cancelReason);

    const { orderByCode } = await anonymousRead(paid.code!);
    expect(orderByCode.payments.flatMap(payment => payment.refunds.map(refund => refund.reason))).toEqual([refundReason]);
    expect(orderByCode.payments.flatMap(payment => payment.refunds)).toMatchObject([{ state: 'Pending' }]);
    expect(orderByCode.history.items.map(entry => entry.type)).not.toContain('ORDER_REFUND_TRANSITION');
    expect(orderByCode.history.items).toContainEqual({ type: 'ORDER_CANCELLATION', data: expect.objectContaining({ reason: cancelReason }) });
  });

  it('P8: a POS order’s back-office refund and Admin cancel are neutral on the Shop API', async () => {
    const sale = freshSale();
    sale.payload.customer = { customerId: till.customerId };
    const result = await run(sale);
    expect(result.status).toBe('applied');
    const { orderId: id, displayId: code } = result.serverRefs!;
    expect(code).toEqual(expect.any(String));
    if (!code) throw new Error('no displayId');
    const refundReason = `p8-refund-${randomUUID()}`;
    const cancelReason = `p8-cancel-${randomUUID()}`;
    await adminRefundAndCancel(id, refundReason, cancelReason, 300);

    const anonymous = await anonymousRead(code);
    const customer = await customerRead(code);
    expect(customer.activeCustomer.orders.items).toHaveLength(1);
    for (const [response, order] of [[anonymous, anonymous.orderByCode], [customer, customer.activeCustomer.orders.items[0]]] as const) {
      const serialized = JSON.stringify(response);
      expect(serialized).not.toContain(refundReason);
      expect(serialized).not.toContain(cancelReason);
      expect(order.payments.flatMap(payment => payment.refunds.map(refund => refund.reason))).toEqual([SHOP_REFUND_REASON]);
      const transitions = order.history.items.filter(entry => entry.type === 'ORDER_REFUND_TRANSITION');
      expect(transitions.length).toBeGreaterThan(0);
      for (const entry of transitions) expect(entry.data.reason).toBe(SHOP_REFUND_REASON);
      expect(order.history.items).toContainEqual({ type: 'ORDER_CANCELLATION', data: expect.objectContaining({ reason: SHOP_CANCEL_REASON }) });
    }

    const { order } = await adminClient.query(parse(`query Order($id: ID!) { order(id: $id) {
      payments { refunds { reason } } history { items { type data } }
    } }`), { id });
    expect(order.payments[0].refunds).toEqual([{ reason: refundReason }]);
    expect(order.history.items).toContainEqual({ type: 'ORDER_CANCELLATION', data: expect.objectContaining({ reason: cancelReason }) });
  });

  it('P9: a rejected POS order without a snapshot shows a neutral legacy cancellation reason', async () => {
    const sale = freshSale();
    sale.payload.customer = { customerId: till.customerId };
    const result = await run(sale);
    expect(result.status).toBe('applied');
    const { orderId: id, displayId: code } = result.serverRefs!;
    if (!code) throw new Error('no displayId');
    const db = server.app.get(TransactionalConnection).rawConnection;
    await db.getRepository(TallyCommand).update({ id: sale.id }, { status: 'needs_admin' });
    const cleared = await db.getRepository(Order).update(environment.decode(id), { customFields: { tallySnapshot: null } });
    expect(cleared.affected).toBe(1);
    const note = `p9-admin-note-${randomUUID()}`;
    const { tallyResolveNeedsAdmin } = await adminClient.query(parse(`mutation Reject($commandId: String!, $note: String!) {
      tallyResolveNeedsAdmin(commandId: $commandId, resolution: rejected, note: $note) { id status }
    }`), { commandId: sale.id, note });
    expect(tallyResolveNeedsAdmin).toEqual({ id: sale.id, status: 'rejected' });

    const { order } = await adminClient.query(parse(`query Order($id: ID!) { order(id: $id) { history { items { id type data } } } }`), { id });
    const cancellation = order.history.items.find((entry: { type: string }) => entry.type === 'ORDER_CANCELLATION');
    const legacy = `p9-legacy-${randomUUID()}`;
    const updated = await db.getRepository(OrderHistoryEntry).update(environment.decode(cancellation.id), { data: { ...cancellation.data, reason: legacy } });
    expect(updated.affected).toBe(1);

    const anonymous = await anonymousRead(code);
    const customer = await customerRead(code);
    expect(customer.activeCustomer.orders.items).toHaveLength(1);
    for (const [response, read] of [[anonymous, anonymous.orderByCode], [customer, customer.activeCustomer.orders.items[0]]] as const) {
      const serialized = JSON.stringify(response);
      expect(serialized).not.toContain(note);
      expect(serialized).not.toContain(legacy);
      expect(read.history.items).toContainEqual({ type: 'ORDER_CANCELLATION', data: expect.objectContaining({ reason: SHOP_CANCEL_REASON }) });
    }
  });

  it('P10: a POS order resolved as applied without a snapshot shows neutral Admin refund and cancel reasons', async () => {
    const sale = freshSale();
    sale.payload.customer = { customerId: till.customerId };
    const result = await run(sale);
    expect(result.status).toBe('applied');
    const { orderId: id, displayId: code } = result.serverRefs!;
    if (!code) throw new Error('no displayId');
    const db = server.app.get(TransactionalConnection).rawConnection;
    await db.getRepository(TallyCommand).update({ id: sale.id }, { status: 'needs_admin' });
    const cleared = await db.getRepository(Order).update(environment.decode(id), { customFields: { tallySnapshot: null } });
    expect(cleared.affected).toBe(1);
    const { tallyResolveNeedsAdmin } = await adminClient.query(parse(`mutation Apply($commandId: String!) {
      tallyResolveNeedsAdmin(commandId: $commandId, resolution: applied, note: "checked the till") { id status }
    }`), { commandId: sale.id });
    expect(tallyResolveNeedsAdmin).toEqual({ id: sale.id, status: 'applied' });
    const refundReason = `p10-refund-${randomUUID()}`;
    const cancelReason = `p10-cancel-${randomUUID()}`;
    await adminRefundAndCancel(id, refundReason, cancelReason, 300);

    const anonymous = await anonymousRead(code);
    const customer = await customerRead(code);
    expect(customer.activeCustomer.orders.items).toHaveLength(1);
    for (const [response, order] of [[anonymous, anonymous.orderByCode], [customer, customer.activeCustomer.orders.items[0]]] as const) {
      const serialized = JSON.stringify(response);
      expect(serialized).not.toContain(refundReason);
      expect(serialized).not.toContain(cancelReason);
      expect(order.payments.flatMap(payment => payment.refunds.map(refund => refund.reason))).toEqual([SHOP_REFUND_REASON]);
      expect(order.history.items).toContainEqual({ type: 'ORDER_CANCELLATION', data: expect.objectContaining({ reason: SHOP_CANCEL_REASON }) });
    }
  });

  it('P11: a POS order moved between customers names none of them on the Shop API', async () => {
    const customers = [];
    for (const prefix of ['p11a', 'p11b']) {
      const uuid = randomUUID();
      const input = { firstName: `${prefix}-${uuid}`, lastName: `${prefix}-last-${uuid}`, emailAddress: `${prefix}-${uuid}@example.com` };
      const { createCustomer } = await adminClient.query(parse(`mutation Customer($input: CreateCustomerInput!) {
        createCustomer(input: $input) { ... on Customer { id } ... on ErrorResult { errorCode message } }
      }`), { input });
      expect(createCustomer).toMatchObject({ id: expect.any(String) });
      customers.push({ id: createCustomer.id, ...input });
    }
    const [customerA, customerB] = customers;
    const sale = freshSale();
    sale.payload.customer = { customerId: customerA.id };
    const result = await run(sale);
    expect(result.status).toBe('applied');
    const { orderId: id, displayId: code } = result.serverRefs!;
    if (!code) throw new Error('no displayId');
    for (const customerId of [customerB.id, till.customerId]) {
      await adminClient.query(parse(`mutation Customer($input: SetOrderCustomerInput!) {
        setOrderCustomer(input: $input) { id }
      }`), { input: { orderId: id, customerId } });
    }

    const anonymous = await anonymousRead(code);
    const customer = await customerRead(code);
    expect(customer.activeCustomer.orders.items).toHaveLength(1);
    for (const [response, order] of [[anonymous, anonymous.orderByCode], [customer, customer.activeCustomer.orders.items[0]]] as const) {
      const serialized = JSON.stringify(response);
      for (const { firstName, lastName, emailAddress } of customers) {
        for (const value of [firstName, lastName, emailAddress]) expect(serialized).not.toContain(value);
      }
      const changes = order.history.items.filter(entry => entry.type === 'ORDER_CUSTOMER_UPDATED');
      expect(changes).toHaveLength(2);
      for (const entry of changes) expect(entry.data).toEqual({});
    }

    const { order } = await adminClient.query(parse(`query Order($id: ID!) {
      order(id: $id) { history { items { type data } } }
    }`), { id });
    expect(order.history.items).toContainEqual({ type: 'ORDER_CUSTOMER_UPDATED', data: expect.objectContaining({
      previousCustomerName: expect.stringContaining(customerA.firstName), newCustomerName: expect.stringContaining(customerB.firstName),
    }) });
    expect(order.history.items).toContainEqual({ type: 'ORDER_CUSTOMER_UPDATED', data: expect.objectContaining({
      previousCustomerName: expect.stringContaining(customerB.firstName),
    }) });
  });

  const createCustomer = parse(`mutation Customer($input: CreateCustomerInput!) {
    createCustomer(input: $input) { ... on Customer { id emailAddress } ... on ErrorResult { errorCode message } }
  }`);
  const moveOrder = parse(`mutation Move($input: SetOrderCustomerInput!) {
    setOrderCustomer(input: $input) { id }
  }`);
  const draft = parse(`mutation Draft($orderId: ID!, $customerId: ID!) {
    setCustomerForDraftOrder(orderId: $orderId, customerId: $customerId) { ... on Order { id } ... on ErrorResult { errorCode message } }
  }`);
  const fields = 'fullName streetLine1 city postalCode countryCode';
  const addresses = `billingAddress { ${fields} } shippingAddress { ${fields} }`;
  const adminOrder = parse(`query Order($id: ID!) { order(id: $id) { ${addresses} } }`);
  const money = parse(`query Money($id: ID!) { order(id: $id) {
    currencyCode subTotal subTotalWithTax total totalWithTax
    discounts { amount amountWithTax } promotions { id } lines { linePriceWithTax taxRate }
  } }`);
  const DE = { firstName: 'Ada', lastName: 'Lovelace', address1: `Hauptstr. ${randomUUID()}`, city: 'Berlin', postcode: '10115', country: 'DE' };
  const empty = { fullName: null, streetLine1: null, city: null, postalCode: null, countryCode: null };
  const cleared = { billingAddress: empty, shippingAddress: empty };

  async function posSaleWithAddresses(customerEmail: string) {
    const sale = freshSale();
    const customer = { email: customerEmail, billing: DE, shipping: DE };
    sale.payload.customer = customer;
    const result = await run({ ...sale, version: 11 } as unknown as typeof sale);
    expect(result.status, JSON.stringify(result)).toBe('applied');
    const { orderId: id, displayId: code } = result.serverRefs!;
    const stored = { fullName: 'Ada Lovelace', streetLine1: DE.address1, city: DE.city, postalCode: DE.postcode, countryCode: DE.country };
    expect((await adminClient.query(adminOrder, { id })).order).toEqual({ billingAddress: stored, shippingAddress: stored });
    return { id, code, stored: { billingAddress: stored, shippingAddress: stored } };
  }

  it("P12: a POS order moved to another customer keeps none of the earlier customer's addresses", async () => {
    const input = { firstName: 'Ada', lastName: 'Lovelace', emailAddress: `p12-${randomUUID()}@example.com` };
    const { createCustomer: customerA } = await adminClient.query(createCustomer, { input });
    expect(customerA).toMatchObject({ id: expect.any(String), emailAddress: input.emailAddress });
    const { id, code } = await posSaleWithAddresses(customerA.emailAddress);
    const { order: before } = await adminClient.query(money, { id });
    expect(before.promotions).toEqual([]);
    let promotionId: string | undefined;
    try {
      const created = await adminClient.query(parse(`mutation Promotion($input: CreatePromotionInput!) {
        createPromotion(input: $input) { ... on Promotion { id enabled couponCode } ... on ErrorResult { message } }
      }`), { input: {
        enabled: true, startsAt: '2020-01-01T00:00:00.000Z', endsAt: '2099-01-01T00:00:00.000Z',
        translations: [{ languageCode: 'en', name: 'P12 order percentage discount', description: '' }],
        conditions: [{ code: 'minimum_order_amount', arguments: [
          { name: 'amount', value: '0' }, { name: 'taxInclusive', value: 'false' },
        ] }],
        actions: [{ code: 'order_percentage_discount', arguments: [{ name: 'discount', value: '10' }] }],
      } });
      promotionId = created.createPromotion.id;
      expect(created.createPromotion, JSON.stringify(created)).toMatchObject({ enabled: true, couponCode: null });

    expect((await adminClient.query(moveOrder, { input: { orderId: id, customerId: till.customerId } })).setOrderCustomer.id).toBe(id);
    expect((await adminClient.query(adminOrder, { id })).order).toEqual(cleared);

    expect(await shopClient.asUserWithCredentials(till.email, till.password)).toMatchObject({ identifier: till.email });
    const own = await shopClient.query(parse(`query Orders($code: String!) {
      activeCustomer { orders(options: { filter: { code: { eq: $code } } }) { items { ${addresses} } } }
    }`), { code });
    expect(own.activeCustomer.orders.items).toHaveLength(1);
    await shopClient.asAnonymousUser();
    const anonymous = await shopClient.query(parse(`query Order($code: String!) {
      orderByCode(code: $code) { ${addresses} }
    }`), { code });
    for (const [response, order] of [[own, own.activeCustomer.orders.items[0]], [anonymous, anonymous.orderByCode]]) {
      const serialized = JSON.stringify(response);
      expect(serialized).not.toContain(DE.address1);
      expect(serialized).not.toContain('Berlin');
      expect(order).toEqual(cleared);
    }

    expect((await adminClient.query(moveOrder, { input: { orderId: id, customerId: customerA.id } })).setOrderCustomer.id).toBe(id);
    expect((await adminClient.query(adminOrder, { id })).order).toEqual(cleared);
      const { order: after } = await adminClient.query(money, { id });
      expect(after).toEqual(before);
    } finally {
      if (promotionId) await adminClient.query(parse(`mutation Disable($input: UpdatePromotionInput!) {
        updatePromotion(input: $input) { ... on Promotion { id enabled } }
      }`), { input: { id: promotionId, enabled: false } });
    }
  });

  it('P13: a storefront order moved to another customer keeps its address', async () => {
    const shop = await guestOrder(shopClient, variantIds.mug[0], `p13-${randomUUID()}@customer.example`);
    const streetLine1 = `Hauptstr. ${randomUUID()}`;
    const { setOrderShippingAddress } = await shopClient.query(parse(`mutation Address($street: String!) {
      setOrderShippingAddress(input: { fullName: "Ada Lovelace", streetLine1: $street, city: "Berlin", postalCode: "10115", countryCode: "DE" }) {
        ... on Order { shippingAddress { streetLine1 } } ... on ErrorResult { errorCode message }
      }
    }`), { street: streetLine1 });
    expect(setOrderShippingAddress).toEqual({ shippingAddress: { streetLine1 } });
    await shop.setShipping(storefront.standardShippingId);
    await shop.arrangePayment();
    const paid = await shop.pay(storefront.dummyPaymentCode);
    expect(paid).toMatchObject({ state: 'PaymentSettled' });
    const input = { firstName: 'New', lastName: 'Customer', emailAddress: `p13-${randomUUID()}@example.com` };
    const { createCustomer: target } = await adminClient.query(createCustomer, { input });
    expect(target).toMatchObject({ id: expect.any(String) });
    expect((await adminClient.query(moveOrder, { input: { orderId: paid.id, customerId: target.id } })).setOrderCustomer.id).toBe(paid.id);
    const shipping = parse(`query Order($id: ID!) {
      order(id: $id) { shippingAddress { streetLine1 } }
    }`);
    const { order } = await adminClient.query(shipping, { id: paid.id });
    expect(order.shippingAddress.streetLine1).toBe(streetLine1);
    const { createCustomer: second } = await adminClient.query(createCustomer, { input: { ...input, emailAddress: `p13-${randomUUID()}@example.com` } });
    expect((await adminClient.query(draft, { orderId: paid.id, customerId: second.id })).setCustomerForDraftOrder.id).toBe(paid.id);
    expect((await adminClient.query(shipping, { id: paid.id })).order.shippingAddress.streetLine1).toBe(streetLine1);
  });

  it('P14: moving a placed POS sale through the draft mutation clears addresses without repricing', async () => {
    const { id, code } = await posSaleWithAddresses(`p14-${randomUUID()}@example.com`);
    const { order: before } = await adminClient.query(money, { id });
    expect((await adminClient.query(draft, { orderId: id, customerId: till.customerId })).setCustomerForDraftOrder.id).toBe(id);
    expect((await adminClient.query(adminOrder, { id })).order).toEqual(cleared);
    await shopClient.asAnonymousUser();
    const anonymous = await shopClient.query(parse(`query Order($code: String!) { orderByCode(code: $code) { ${addresses} } }`), { code });
    expect(anonymous.orderByCode).toEqual(cleared);
    expect(JSON.stringify(anonymous)).not.toContain(DE.address1);
    expect(JSON.stringify(anonymous)).not.toContain('Berlin');
    expect((await adminClient.query(money, { id })).order).toEqual(before);
  });

  it('P15: setting the same customer through the draft mutation leaves the placed POS sale untouched', async () => {
    const { id, stored } = await posSaleWithAddresses(`p15-${randomUUID()}@example.com`);
    const details = parse(`query Order($id: ID!) { order(id: $id) { updatedAt customer { id } } }`);
    const { order: before } = await adminClient.query(details, { id });
    expect((await adminClient.query(draft, { orderId: id, customerId: before.customer.id })).setCustomerForDraftOrder.id).toBe(id);
    expect((await adminClient.query(adminOrder, { id })).order).toEqual(stored);
    expect((await adminClient.query(details, { id })).order.updatedAt).toBe(before.updatedAt);
  });

  it('P16: removing the customer of a placed POS sale clears both addresses', async () => {
    const { id } = await posSaleWithAddresses(`p16-${randomUUID()}@example.com`);
    const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    const connection = server.app.get(TransactionalConnection);
    await connection.withTransaction(ctx, async tx => {
      const orders = connection.getRepository(tx, Order);
      const order = await server.app.get(OrderService).findOne(tx, environment.decode(id));
      assert.isDefined(order);
      Object.assign(order, { customer: null });
      await orders.save(order, { reload: false });
    });
    expect((await adminClient.query(adminOrder, { id })).order).toEqual(cleared);
  });

  it('P17: rolling back a placed POS customer change preserves the customer and addresses', async () => {
    const { id, stored } = await posSaleWithAddresses(`p17-${randomUUID()}@example.com`);
    const owner = parse(`query Order($id: ID!) { order(id: $id) { customer { id } } }`);
    const { order: before } = await adminClient.query(owner, { id });
    expect(before.customer.id).not.toBe(till.customerId);
    const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    const tillCustomer = await server.app.get(CustomerService).findOne(ctx, environment.decode(till.customerId));
    const connection = server.app.get(TransactionalConnection);
    await expect(connection.withTransaction(ctx, async tx => {
      await server.app.get(OrderService).addCustomerToOrder(tx, environment.decode(id), tillCustomer!);
      const order = await connection.getRepository(tx, Order).findOneOrFail({ where: { id: environment.decode(id) } });
      expect(order.billingAddress).toEqual({});
      expect(order.shippingAddress).toEqual({});
      throw new Error('p17 rollback');
    })).rejects.toThrow('p17 rollback');
    expect((await adminClient.query(adminOrder, { id })).order).toEqual(stored);
    expect((await adminClient.query(owner, { id })).order.customer.id).toBe(before.customer.id);
  });

  it('P18: a partial save that moves a placed POS sale clears the stored addresses', async () => {
    const { id } = await posSaleWithAddresses(`p18-${randomUUID()}@example.com`);
    const ctx = await server.app.get(RequestContextService).create({ apiType: 'admin' });
    const connection = server.app.get(TransactionalConnection);
    await connection.withTransaction(ctx, async tx => {
      const stored = await connection.getRepository(tx, Order).findOneOrFail({ where: { id: environment.decode(id) } });
      const tillCustomer = await server.app.get(CustomerService).findOne(tx, environment.decode(till.customerId));
      assert.isDefined(tillCustomer);
      await connection.getRepository(tx, Order).save({ id: stored.id, customer: { id: tillCustomer.id } } as unknown as Order, { reload: false });
    });
    expect((await adminClient.query(adminOrder, { id })).order).toEqual(cleared);
  });
});
