// @vitest-environment happy-dom
import type { AddressEditorValue } from '@tallyui/components';
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { removeCustomerAddress, useSavedAddresses, type SavedAddress } from './customer-address-remove';
import { saveCustomer, useCustomerAddresses } from './customer-edit';
import type { CustomerRow } from './customer-list';
import { CustomerSheet } from './customer-sheet';
import type { Session } from './session';

let form: {
  onChangeField(field: string, value: string): void;
  onChangeAddresses(next: AddressEditorValue): void;
  addresses?: AddressEditorValue;
};
vi.mock('react-native', () => ({
  ScrollView: ({ children }: { children: ReactNode }) => children,
  Pressable: ({ children }: { children: ReactNode }) => children,
  TextInput: () => null,
}));
vi.mock('@tallyui/components', () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => open ? children : null,
  DialogContent: ({ children }: { children: ReactNode }) => children,
  DialogHeader: ({ children }: { children: ReactNode }) => children,
  DialogTitle: ({ children }: { children: ReactNode }) => children,
  HStack: ({ children }: { children: ReactNode }) => children,
  VStack: ({ testID, children }: { testID?: string; children: ReactNode }) => createElement('div', { 'data-testid': testID }, children),
  Button: (props: { testID: string; disabled?: boolean; children: ReactNode; onPress(): void }) =>
    createElement('button', { 'data-testid': props.testID, disabled: props.disabled, onClick: props.onPress }, props.children),
  Text: ({ testID, children }: { testID?: string; children: ReactNode }) => createElement('span', { 'data-testid': testID }, children),
  CustomerForm: (props: typeof form) => { form = props; return null; },
  CustomerOrderHistory: () => null,
  useT: () => englishT,
}));
vi.mock('./customer-edit', async (importOriginal) => ({
  ...await importOriginal<typeof import('./customer-edit')>(),
  useCustomerAddresses: vi.fn(), saveCustomer: vi.fn(),
}));
vi.mock('./customer-address-remove', async (importOriginal) => ({
  ...await importOriginal<typeof import('./customer-address-remove')>(), useSavedAddresses: vi.fn(), removeCustomerAddress: vi.fn(),
}));
vi.mock('./customer-notes', async (importOriginal) => ({
  ...await importOriginal<typeof import('./customer-notes')>(), useCustomerNotes: () => ({ notes: [], read: 'done', reload: () => {} }),
}));
vi.mock('./customer-account', async (importOriginal) => ({
  ...await importOriginal<typeof import('./customer-account')>(), useCustomerAccount: () => null,
}));
vi.mock('./customer-fields', async (importOriginal) => ({
  ...await importOriginal<typeof import('./customer-fields')>(), useCustomerFields: () => null,
}));
vi.mock('./customer-orders', async (importOriginal) => ({
  ...await importOriginal<typeof import('./customer-orders')>(), useCustomerOrders: () => ({}),
}));
vi.mock('./language-setting', () => ({ useDateLocale: () => 'en-GB' }));

const session = { url: 'https://shop.example.com' } as Session;
const row: CustomerRow = {
  id: 'c1', firstName: 'Ann', lastName: 'Lee', email: 'ann@example.com', phone: null,
  billingAddress: [], groups: [], createdAt: '2026-12-01T00:00:00Z',
};
const stored: AddressEditorValue = { billing: { address1: '1 High St', city: 'Leeds', country: 'GB' } };
const saved: SavedAddress[] = [{ id: 'a1', street: '1 High St', city: 'Leeds', billing: true, shipping: true }];
const unread = englishT('vendurepos.customer_address_remove.unread');
const onClose = vi.fn();
const onSaved = vi.fn();
let savedNow: SavedAddress[] | null;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
function render(open = true) {
  root.render(createElement(CustomerSheet, { session, row, open, onClose, onSaved, canRemoveAddress: true }));
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.clearAllMocks();
  savedNow = null;
  vi.mocked(useSavedAddresses).mockImplementation(() => savedNow);
  vi.mocked(useCustomerAddresses).mockReturnValue({ stored });
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
const element = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const removeBilling = () => act(() => form.onChangeAddresses({ ...form.addresses, billing: undefined }));

it('clears the unread removal error when saved addresses arrive without opening confirmation', () => {
  act(() => render());
  removeBilling();
  expect(element('customer-sheet-error')?.textContent).toBe(unread);

  savedNow = saved;
  act(() => render());
  expect(element('customer-sheet-error')).toBeNull();
  expect(element('customer-sheet-address-confirm')).toBeNull();
});

it('keeps a save error when saved addresses arrive: only the unread text is cleared', async () => {
  act(() => render());
  act(() => form.onChangeField('firstName', 'Anne'));
  const error = 'The store refused this save.';
  vi.mocked(saveCustomer).mockResolvedValueOnce({ error });
  await act(async () => { element('customer-sheet-save')!.click(); });
  expect(element('customer-sheet-error')?.textContent).toBe(error);

  savedNow = saved;
  act(() => render());
  expect(element('customer-sheet-error')?.textContent).toBe(error);
  act(() => element('customer-sheet-close')!.click());
  expect(onClose).toHaveBeenCalledWith(false);
});

it('reports an unclear save when the sheet closes', async () => {
  act(() => render());
  act(() => form.onChangeField('firstName', 'Anne'));
  vi.mocked(saveCustomer).mockResolvedValueOnce({ error: englishT('vendurepos.customer_edit.save_unknown'), unclear: true });
  await act(async () => { element('customer-sheet-save')!.click(); });
  act(() => element('customer-sheet-close')!.click());
  expect(onClose).toHaveBeenCalledWith(true);
});

it('reports an unclear removal only for this opening of the sheet', async () => {
  savedNow = saved;
  act(() => render());
  removeBilling();
  vi.mocked(removeCustomerAddress).mockResolvedValueOnce({ error: englishT('vendurepos.customer_address_remove.unreached'), unclear: true });
  await act(async () => { element('customer-sheet-address-confirm-remove')!.click(); });
  act(() => element('customer-sheet-close')!.click());
  expect(onClose).toHaveBeenNthCalledWith(1, true);
  act(() => render(false));
  act(() => render());
  act(() => element('customer-sheet-close')!.click());
  expect(onClose).toHaveBeenNthCalledWith(2, false);
});

it('opens confirmation without an error when billing is removed after saved addresses arrive', () => {
  savedNow = saved;
  act(() => render());
  removeBilling();
  expect(element('customer-sheet-address-confirm')).not.toBeNull();
  expect(element('customer-sheet-error')).toBeNull();
});

it('clears the unread removal error when the saved-address read answers with no addresses', () => {
  act(() => render());
  removeBilling();
  expect(element('customer-sheet-error')?.textContent).toBe(unread);

  savedNow = [];
  act(() => render());
  expect(element('customer-sheet-error')).toBeNull();
});

it('says the store keeps extra address fields only when it does', () => {
  vi.mocked(useCustomerAddresses).mockReturnValue({ stored: null, inVendure: true });
  act(() => render());
  expect(element('customer-sheet-address-vendure')?.textContent).toBe('This store keeps extra address fields. Edit addresses in Vendure.');
  expect(element('customer-sheet-address-unread')).toBeNull();
});

it("says the addresses couldn't be read when they couldn't", () => {
  vi.mocked(useCustomerAddresses).mockReturnValue({ stored: null, unread: true });
  act(() => render());
  expect(element('customer-sheet-address-unread')?.textContent)
    .toBe("Addresses can't be edited now, because the store didn't send what the till needs for that. Check the connection. Then save or close this customer and open it again.");
  expect(element('customer-sheet-address-vendure')).toBeNull();
});
