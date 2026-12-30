import { randomUUID } from 'node:crypto';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPluginTestEnvironment } from './env';

describe('receipt name, address and phone', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient } = environment;
  let base: string;
  let first: string;
  let second: { id: string; token: string };

  beforeAll(async () => {
    await environment.init();
    base = await server.app.getUrl();
    const { activeChannel, zones } = await adminClient.query<{
      activeChannel: { id: string }; zones: { items: Array<{ id: string; name: string }> };
    }>(parse('query { activeChannel { id } zones { items { id name } } }'));
    first = activeChannel.id;
    const denmark = zones.items.find(zone => zone.name === 'Denmark')!.id;
    const { createChannel } = await adminClient.query<{ createChannel: { id: string; token: string } }>(parse(`
      mutation Channel($input: CreateChannelInput!) { createChannel(input: $input) { ... on Channel { id token } } }`), { input: {
      code: 'receipt-second', token: 'receipt-second-token', defaultLanguageCode: 'en', pricesIncludeTax: false,
      defaultCurrencyCode: 'EUR', availableCurrencyCodes: ['EUR'], defaultTaxZoneId: denmark, defaultShippingZoneId: denmark,
    } });
    second = createChannel;
  });
  afterAll(() => server.destroy());

  async function fill(id: string, name: string | null, address: string | null, phone: string | null) {
    const { updateChannel } = await adminClient.query<{ updateChannel: { id: string } }>(parse(`
      mutation Fill($input: UpdateChannelInput!) { updateChannel(input: $input) { ... on Channel { id } } }`), { input: {
      id, customFields: { tallyReceiptName: name, tallyReceiptAddress: address, tallyReceiptPhone: phone } } });
    expect(updateChannel.id).toBe(id);
  }
  const read = (headers: Record<string, string>) => fetch(`${base}/tally/v1/info`, { headers });
  const receiptStore = async (headers: Record<string, string> = {}) =>
    (await (await read({ Authorization: `Bearer ${adminClient.getAuthToken()}`, ...headers })).json()).receiptStore;

  async function tokenWith(permission: 'TallyPosSell' | 'ReadOrder') {
    const { createRole } = await adminClient.query<{ createRole: { id: string } }>(parse(`mutation Role($input: CreateRoleInput!) {
      createRole(input: $input) { id }
    }`), { input: { code: `receipt-${permission}`, description: permission, permissions: [permission], channelIds: [first] } });
    const emailAddress = `${permission}-${randomUUID()}@till.example`;
    await adminClient.query(parse(`mutation Admin($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }`),
      { input: { firstName: 'Till', lastName: permission, emailAddress, password: 'till-password', roleIds: [createRole.id] } });
    const response = await fetch(`${base}/admin-api`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `mutation { login(username: "${emailAddress}", password: "till-password") { ... on CurrentUser { id } } }` }),
    });
    const token = response.headers.get('vendure-auth-token');
    expect(token).toBeTruthy();
    return { Authorization: `Bearer ${token}` };
  }

  it('R1 a fresh channel sends three empty texts', async () => {
    expect(await receiptStore()).toEqual({ v: 1, name: '', address: '', phone: '' });
  });

  it('R2 what an admin typed comes back exactly as typed', async () => {
    const address = '  12 Market Street\n\nDublin 2  \nIreland\n';
    await fill(first, ' Corner Shop ', address, ' 020 915 0100 ');
    expect(await receiptStore()).toEqual({ v: 1, name: ' Corner Shop ', address, phone: ' 020 915 0100 ' });
  });

  it("R3 each channel's token gets its own values", async () => {
    await fill(first, 'First', '1 First Street', '111');
    await fill(second.id, 'Second', '2 Second Street', '222');
    expect(await receiptStore()).toEqual({ v: 1, name: 'First', address: '1 First Street', phone: '111' });
    expect(await receiptStore({ 'vendure-token': second.token })).toEqual({ v: 1, name: 'Second', address: '2 Second Street', phone: '222' });
  });

  it('R4 an emptied field is sent as an empty text', async () => {
    await fill(first, 'First', '1 First Street', '111');
    await fill(first, null, '', '111');
    expect(await receiptStore()).toEqual({ v: 1, name: '', address: '', phone: '111' });
  });

  it('R5 only a till user gets them', async () => {
    const texts = ['NAME-MARKER-95', 'ADDRESS-MARKER-95', 'PHONE-MARKER-95'];
    await fill(first, texts[0], texts[1], texts[2]);
    for (const headers of [{}, await tokenWith('ReadOrder')]) {
      const refused = await read(headers);
      expect(refused.status).toBe(403);
      const body = await refused.text();
      for (const text of texts) expect(body).not.toContain(text);
    }
    expect(await receiptStore(await tokenWith('TallyPosSell'))).toEqual({ v: 1, name: texts[0], address: texts[1], phone: texts[2] });
  });
});
