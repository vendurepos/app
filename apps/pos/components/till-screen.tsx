import type { VendureMoneyUnits } from '@tallyui/connector-vendure';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Platform, ScrollView, useWindowDimensions, View } from 'react-native';
import { Stack, useFocusEffect } from 'expo-router';
import Constants from 'expo-constants';
import {
  AppShell, Button, Catalogue, ClosureSheet, ConnectivityToast, HStack, OpenRegisterCard, OpenSaleTabs, PaidBackToast, ParkedSales, RegisterBar, RegisterColumn, RegisterPanel,
  SyncStatus, TenderPane, Text, VStack, type ProductFilterChip,
  IconButton, ShortcutHelpSheet, ShortcutProvider, posProductColumns, useScale, useTender,
} from '@tallyui/components';
import { ConnectorProvider, minorUnitDigits, useStockOverlaid, useTraitContext, type PaymentMethodDescriptor, type ProductTraits, type ServerCapabilities } from '@tallyui/core';
import {
  capturedMinor, catalogueEntries, CurrencyProvider, findEntryByCode, openSales, parkedOrderSummaries$, registerCommandsLogger, summarizeOutboxHealth, TaxProvider, taxProviderProps, useCurrencyFormatter,
  createTaxContext, reopenRefusedOrder, type ParkedCashAnswer,
  useOrderOutbox, useParkedSales, useRegisterOutbox, useRegisterSession, useSale, useSaleDisplay, type OutboxState, type ParkedOrderSummary, type PosRefund, type TillDisplayService, type UseOrderOutboxResult,
} from '@tallyui/pos';
import { Portal } from '@tallyui/primitives';
import type { RxCollection } from 'rxdb';
import { SettingsPanel } from '../components/settings-panel';
import type { SettingsCardId } from '../components/settings-panel';
import type { SettingsSectionId } from '../lib/settings-sections';
import { accessRefused } from '../lib/access-refused';
import { OPEN_SALE_PARKED_BY_ANOTHER, useOpenSaleRefusalLine, useSaleRefusalLine } from '../lib/refusal-line';
import { saleVariantGone, taxClassLookup, variantGoneLookup } from '../lib/reopen-refused';
import { useApprovalSheet } from '../lib/approval-sheet';
import { AddToast, useAddToast } from '../lib/add-toast';
import { loadAutoShowReceipt } from '../lib/auto-show-receipt-setting';
import { loadCompleteWhenPaid } from '../lib/complete-when-paid-setting';
import { useCameraScanner } from '../lib/camera-scan';
import { nativeCamera } from '../lib/native-camera';
import { cameraScanShown, permissionHook } from '../lib/native-camera-core';
import { loadCartSide } from '../lib/cart-side-setting';
import { cartItemCount, cartTabLabel, chargeTaxClasses } from '../lib/cart-totals';
import { PhoneTabBar } from '../lib/phone-tab-bar';
import { refreshCatalogue, removeCatalogueDatabaseWithin } from '../lib/catalogue';
import { closeWarningLines, paidOnOpenSales } from '../lib/close-warnings';
import { useCollectionCategories, useCollections, usePublicCollectionTraits, type CollectionImage } from '../lib/collection-categories';
import { CountSlot } from '../lib/count-slot';
import { ClosureHistory, ClosureList } from '../lib/closure-history-sheet';
import { holdClosuresForOrders, pendingSessionOrders, useClosureWaiting, useFlushOnDrain } from '../lib/closure-hold';
import { countDescription } from '../lib/count-heading';
import { feeCouponBlock } from '../lib/coupon-fee';
import { createTillDiscountCodes } from '../lib/coupon-pricing';
import { FeeCouponGate } from '../lib/coupon-rows';
import { useDefaultCustomer } from '../lib/default-customer';
import { discardParkedSale } from '../lib/discard-parked';
import { DropCommandsSheet } from '../lib/drop-commands-sheet';
import { useDroppableCommands } from '../lib/dropped-commands';
import { useReportHeldPayment } from '../lib/held-payment';
import { withDemoSaleEvent } from '../lib/demo/analytics';
import { DEMO_STORE_ORIGIN } from '../lib/demo/fetch';
import { HandOverConfirm } from '../lib/hand-over';
import { checkCashier, type CashierCheckFailure } from '../lib/cashier-check';
import { CashierCheckSheet } from '../lib/cashier-check-sheet';
import { cashierHolds, CashierPermissionsContext } from '../lib/cashier-permissions';
import { clearDeviceCashier, deviceCashierPlace, loadDeviceCashier, saveDeviceCashier } from '../lib/device-cashier';
import { forgetCashier, recordCheckedCashier, savedCashiers } from '../lib/saved-cashiers';
import { handToRows, parkedByAnother, parkForSignOut, parkForSwitch, switchCashier, type HandToRow } from '../lib/switch-cashier';
import { parkedLists, type ParkedTriple } from '../lib/parked-takeover';
import { OtherParkedSheet } from '../lib/other-parked-sheet';
import { ParkedDiscardSheet } from '../lib/parked-discard-sheet';
import { usesStoreApproval } from '../lib/manager-approval';
import { useCashierCheckAdvertised } from '../lib/use-cashier-check';
import { liveSaleView, usePublishLiveSale, type LiveSale, type LiveSaleRef } from '../lib/live-sale';
import { useOwnedDrafts } from '../lib/use-owned-drafts';
import { subscribeLogEntries, unreadErrorCount } from '../lib/log-buffer';
import { logout } from '../lib/logout';
import { FolderIcon, SlidersIcon, StoreIcon } from '../lib/nav-icons';
import { loadOpenOrdersPosition } from '../lib/open-orders-position-setting';
import { OrdersPanel, type OrdersScope } from '../lib/orders-panel';
import { CustomersPanel } from '../lib/customers-panel';
import { useTillCustomerDisplay } from '../lib/customer-display';
import { ProductsPanel } from '../lib/products-panel';
import { useFacetTermPills } from '../lib/product-facets';
import { useCustomersReadable } from '../lib/customer-list';
import { onTillSince } from '../lib/on-till';
import { OrderReceipt } from '../lib/order-receipt';
import type { OpenOrderRow } from '../lib/order-detail';
import { OrderSheet } from '../lib/order-sheet';
import { openOrderStore, orderDrafts, ordersDatabaseName, outboxStoreKey, registerCollections } from '../lib/orders-db';
import { sessionMoneyPrecision, tillStoreUnits, type StoreMoney } from '../lib/store-money';
import { storeOrderTransport, storeRegisterTransport } from '../lib/store-wire';
import { startTenderInSession } from '../lib/pay-gate';
import { loadPriceEditAllowed } from '../lib/price-edit-setting';
import { printLines } from '../lib/print-lines';
import { printXReport } from '../lib/print-x-report';
import { receiptChangeMinor, receiptSkipDue } from '../lib/receipt-hold';
import { RefundSheet, useOpenSessionId } from '../lib/refund-sheet';
import { RefusedCloseCard, storeApprovesCloses } from '../lib/refused-close-card';
import { loadVarianceLimitMinor } from '../lib/register-approval';
import { blindClosureText, registerWasRead, useCloserBlind, useRegisterBlind, withCloserBlind } from '../lib/register-blind';
import { loadCloseBy } from '../lib/register-close-by';
import { loadOpeningFloatMinor } from '../lib/register-float';
import { fetchRegisters, headerPlace, holdsRegister, registerTitle, setTillHoldsSession, type ListedRegister } from '../lib/register-choice';
import { isClosingStatus } from '../lib/register-conflict';
import { RegisterConflictCard } from '../lib/register-conflict-card';
import { registerSyncNotice, useRejectedRegisterCommands } from '../lib/register-sync';
import { RegisterSwitchRows } from '../lib/register-switch';
import { ReportsDrawerCard } from '../lib/reports-drawer-card';
import { ReportsPanel } from '../lib/reports-panel';
import { SaleCart } from '../lib/sale-cart';
import { addressBlocked, addressZoneBlockText, beginCheckout, liveSaleAddresses, retryOrders, useSaleAddressPrefill, useTaxZone } from '../lib/sale-address';
import { AddressZoneGate, SaleCustomer } from '../lib/sale-customer';
import { SaleReceipt } from '../lib/sale-receipt';
import { loadCameraPanelHeight, saveCameraPanelHeight } from '../lib/scanner-settings';
import { defaultStore, sessionContext, sessionKey, tillIdentity, type Session } from '../lib/session';
import { withSessionEpoch } from '../lib/session-epochs';
import { useSession } from '../lib/session-context';
import { SignInAgain } from '../lib/sign-in-again';
import { signOutLockReason } from '../lib/sign-out-lock';
import { useSwitchLock } from '../lib/switch-lock';
import { errorDetail, orderStoreFailureMessage } from '../lib/storage-start-failure';
import { storeLabel } from '../lib/store-label';
import { StoreHealthPanel } from '../lib/store-health-panel';
import { attentionRows, changesWaiting, readyToSell } from '../lib/store-health';
import { useDateLocale } from '../lib/language-setting';
import type { AppT } from '../lib/app-strings';
import { useAppT } from '../lib/use-app-t';
import { syncNow } from '../lib/sync-now';
import { useFreshList } from '../lib/use-fresh-list';
import { SyncNowControl } from '../lib/sync-now-control';
import { CashierSheet, CashierShift, SupportSheet, tillNavItems } from '../lib/till-frame';
import { activeTillNav, tillNavEntries } from '../lib/till-nav';
import { NotificationsSheet } from '../lib/notifications-sheet';
import { tillNotices } from '../lib/notices';
import { boundRegisterId as mintBoundRegisterId, deviceId, rebindRegister } from '../lib/till-ids';
import { tenderTyped } from '../lib/till-tender';
import { useCatalogue } from '../lib/use-catalogue';
import { useConnectivity } from '../lib/use-connectivity';
import { useCatalogueView } from '../lib/use-catalogue-view';
import { useCatalogueFilters } from '../lib/use-catalogue-filters';
import { MIN_REGISTER, readCapabilities, refreshSaleCapabilities, useSaleSettings, type MoneyHold, type MoneyRecheck } from '../lib/use-sale-settings';
import { cardReaderMethodIds, settlesLater } from '../lib/tender-methods';
import { useTenderMethods } from '../lib/use-tender-methods';
import { useReceiptStore, type ReceiptStore } from '../lib/use-receipt-store';
import { useShippingMethods } from '../lib/use-shipping-methods';
import { usePaymentDrivers } from '../lib/payment-drivers';
import { useTerminalFind } from '../lib/terminal-find';
import { ReaderUnknownNotice } from '../lib/reader-unknown-notice';
import { WaitingCardNotice } from '../lib/waiting-card-notice';
import { useCardReaderConnection } from '../lib/card-readers';
import { useWedgeScanner } from '../lib/use-wedge-scanner';
import { createScanDedupe } from '../lib/device-scanner';
import { useDeviceScans } from '../lib/use-device-scans';
import { tenderLabel } from '../lib/tender-label';
import { unsyncedNote, zReportLines } from '../lib/z-report';
import { useZOnClose } from '../lib/use-z-on-close';

// Stamped on each closure; the plugin needs a non-empty softwareVersion.
const APP_VERSION = Constants.expoConfig?.version ?? 'unknown';
// The merchant-facing name SyncStatus puts in its "couldn't find …" detail.
const PLUGIN_NAME = 'the VendurePOS plugin';
// The business day a session opens on is the device's.
const TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
// From this window width the cart sits beside the catalogue; below it, Products and Cart are tabs.
const WIDE_MIN_WIDTH = 768;
// AppShell's own boundary (TallyUI shell/app-shell.tsx): the rail needs WIDE_MIN_WIDTH wide AND this tall, else a drawer.
const FRAME_WIDE_MIN_HEIGHT = 480;
// How long the Cart tab lights up when an add on the Products tab lands in the cart (vendurepos #70), and a cart line
// when an add lands where the cart shows.
const CART_HIGHLIGHT_MS = 600;
// How long the till says a sale's receipt didn't print, with Auto-show receipt off (9.5b review): long enough to read.
const PRINT_FAILED_TOAST_MS = 10_000;
// WCPOS v2 filters the products this long after the last keystroke, not on every key (CHECKLIST 1.10).
const SEARCH_DEBOUNCE_MS = 250;
/** The till's one built-in filter chip; the facet pills follow it (CHECKLIST 1.6). */
const IN_STOCK_PILL = ['inStock'] as const;
// v2's pill glyphs (02d): the shop on In Stock, the folder on each facet pill as on v2's Tag and Brand.
const filterChipIcon = (chip: ProductFilterChip) => (chip === 'inStock' ? <StoreIcon /> : null);
const filterGroupIcon = () => <FolderIcon />;
// Fixed at load (nativeCamera never changes), so the hook order is stable.
const useNativeCameraPermission = permissionHook(nativeCamera);

export { SignedInCatalogue as TillScreen };

function SignedInCatalogue({ session, signOut }: { session: Session; signOut(): void }) {
  const { storeNotice, setSignedIn } = useSession();
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const { width, height } = useWindowDimensions();
  const unit = useScale().variables['--spacing'];
  const t = useAppT();
  const locale = useDateLocale();
  const wide = width >= WIDE_MIN_WIDTH;
  const framePhone = !wide || height < FRAME_WIDE_MIN_HEIGHT;
  // Mirror the refusal because sale settings needs the catalogue's connector before it can check the store money.
  const [moneyHeld, setMoneyHeld] = useState(false);
  const catalogue = useCatalogue(session, moneyHeld);
  const connectivity = useConnectivity(moneyHeld || catalogue.refusal !== null);
  const offline = connectivity !== 'online';
  const customersShown = useCustomersReadable(session);
  const { connector, stockOverlay, stockOverlayAsOf } = catalogue;
  const collections = useCollections(session);
  const shownTraits = usePublicCollectionTraits(session, connector.traits.product, collections);
  const storeMoney = useRef<StoreMoney | undefined>(undefined);
  const recheckMoney = useRef<MoneyRecheck | undefined>(undefined);
  const holdMoney = useRef<MoneyHold | undefined>(undefined);
  const saleSettings = useSaleSettings(session, connector, recheckMoney, holdMoney);
  const storeUnits = useMemo(() => tillStoreUnits(session, saleSettings), [session, saleSettings]);
  useEffect(() => setMoneyHeld(saleSettings.status === 'store_money'), [saleSettings.status]);
  storeMoney.current = saleSettings.status === 'ready' ? saleSettings.money : undefined;
  useEffect(() => {
    // Upgrade a session saved before A1a.
    if (saleSettings.status === 'ready' && session.moneyPrecision === undefined) {
      setSignedIn({ ...session, moneyPrecision: saleSettings.money.precision });
    }
  }, [saleSettings, session, setSignedIn]);
  const customerDisplay = useTillCustomerDisplay(session, saleSettings.status === 'ready' ? saleSettings.capabilities : undefined);
  const tenderMethods = useTenderMethods(session, saleSettings.status === 'ready' ? saleSettings.capabilities : undefined, storeUnits);
  const shippingMethods = useShippingMethods(session, saleSettings.status === 'ready' ? saleSettings.capabilities : undefined);
  const receiptStore = useReceiptStore(session, saleSettings.status === 'ready' ? saleSettings.capabilities : undefined);
  const readerMethodIds = useMemo(() => cardReaderMethodIds(tenderMethods), [tenderMethods]);
  const notices = tillNotices({ capabilities: saleSettings.capabilities }, t);
  const unreadErrors = useSyncExternalStore(subscribeLogEntries, unreadErrorCount, unreadErrorCount);
  const [pending, setPending] = useState(false);
  const [ordersOpen, setOrdersOpen] = useState(false);
  const [ordersScope, setOrdersScope] = useState<OrdersScope>('store');
  const [reportsOpen, setReportsOpen] = useState(false);
  const [customersOpen, setCustomersOpen] = useState(false);
  const [productsOpen, setProductsOpen] = useState(false);
  const [healthOpen, setHealthOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // The section Settings opens on: the sync log from Store health's View log, General every other way.
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>('general');
  const [settingsCard, setSettingsCard] = useState<SettingsCardId | undefined>(undefined);
  useEffect(() => { if (!settingsOpen) { setSettingsSection('general'); setSettingsCard(undefined); } }, [settingsOpen]);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [openOrder, setOpenOrder] = useState<OpenOrderRow | null>(null);
  const [openSaleId, setOpenSaleId] = useState<string | null>(null);
  // Sign-out unmounts the sale: a save still pending (in flight, or failed and not yet retried) would be lost with it.
  const [saving, setSaving] = useState(false);
  // Sign-out unmounts the sale too: a payment it holds would leave the till and the Z with it (#504).
  const [heldPayment, setHeldPayment] = useState(false);
  const [registerId] = useState(() => deviceId(defaultStore()));
  // The store's latest capabilities, for the order.create version of each first send: set when the settings are
  // ready (before the outbox opens) and by a refresh that reads them, never cleared by a failed one.
  const capabilities = useRef<ServerCapabilities | undefined>(undefined);
  useEffect(() => {
    if (saleSettings.status !== 'ready') return;
    capabilities.current = saleSettings.capabilities;
  }, [saleSettings]);
  const [storageFailure, setStorageFailure] = useState<{ error: unknown } | null>(null);
  // Here rather than in the sale, so orders keep sending while the sale shows a notice.
  const outbox = useOrderOutbox({
    storeKey: outboxStoreKey(session, saleSettings), open: (name) => openOrderStore(name, Platform.OS),
    transport: () => storeOrderTransport(() => sessionRef.current, () => storeMoney.current),
    deviceId: registerId,
    onOpenError: (error) => setStorageFailure({ error }),
    getMaxOrderCreateVersion: () => capabilities.current?.orderCreate,
    refreshCapabilities: () => refreshSaleCapabilities({
      // Timed out like the sale's own read, so a hung /info can't hold the outbox's send.
      read: async () => connector.capabilities && await readCapabilities(session, connector),
      hold: holdMoney,
      recheck: recheckMoney.current, money: storeMoney, capabilities,
      startedKey: sessionKey(sessionRef.current), currentKey: () => sessionKey(sessionRef.current),
    }),
  });
  const notice = outboxNotice(outbox.state, t);
  const traitContext = useMemo(() => ({ currency: session.settings.currency }), [session.settings.currency]);
  const currency = session.settings.currency;
  // The register's collections share the orders database, so they open, close and are kept with it.
  const registerStore = useMemo(() => registerCollections(outbox.orders), [outbox.orders]);
  const refunds = useFreshList(registerStore?.refunds ?? null);
  const drafts = useMemo(() => orderDrafts(outbox.orders), [outbox.orders]);
  const [allParked, setAllParked] = useState<ParkedOrderSummary[]>([]);
  useEffect(() => {
    if (!drafts) { setAllParked([]); return; }
    const subscription = parkedOrderSummaries$(drafts).subscribe(setAllParked);
    return () => subscription.unsubscribe();
  }, [drafts]);
  // Every Retry on the till: a tax_zone_mismatch order is sent without its address instead of refused again.
  const retry = useMemo(() => retryOrders(outbox.orders, outbox.requeue), [outbox.orders, outbox.requeue]);
  // Register commands go to the same POST /tally/v1/commands as the orders, from the one register outbox over this
  // collection (TallyUI #357: a second would send twice). No result is applied to the session yet (TallyUI's c2b
  // anchoring), so results are only logged. A closure waits for its session's orders (lib/closure-hold.ts); the till
  // opens its next session meanwhile. The collection is set only once the orders are open, so `orders` is too.
  // The sessions let it settle a refused open (TallyUI 3.8.0).
  const registerOutbox = useRegisterOutbox({
    commands: registerStore?.commands ?? null, deviceId: registerId,
    sessions: registerStore?.sessions ?? null,
    transport: () => holdClosuresForOrders(storeRegisterTransport(() => sessionRef.current, () => storeMoney.current, () => capabilities.current), pendingSessionOrders(outbox.orders!)),
    onResult: (command, result) => registerCommandsLogger.debug('Register command result', { key: command.key, result }),
  });
  const refusedAccess = accessRefused(catalogue.refusal, outbox.state, registerOutbox.state);
  const sessionEnded = outbox.state.authRequired || catalogue.refusal === 'session_ended' || refusedAccess;
  // Once orders have gone, a held closure goes at once rather than at the end of its backoff.
  useFlushOnDrain(outbox.state.pending, () => void registerOutbox.flush());
  const closingWaiting = useClosureWaiting(registerStore?.commands ?? null, outbox.orders);
  const rejectedRegisterCommands = useRejectedRegisterCommands(registerStore?.commands ?? null);
  const droppable = useDroppableCommands(registerStore?.commands ?? null, registerStore?.sessions ?? null);
  const [dropOpen, setDropOpen] = useState(false);
  const [boundRegisterId, setBoundRegisterId] = useState(() => mintBoundRegisterId(defaultStore()));
  // Settings › General may bind this till to another register (CHECKLIST 6.6): re-read it when the Settings panel closes.
  useEffect(() => { if (!settingsOpen) setBoundRegisterId(mintBoundRegisterId(defaultStore())); }, [settingsOpen]);
  const [tenderInProgress, setTenderInProgress] = useState(false);
  const [receiptShown, setReceiptShown] = useState(false);
  const syncShown = !!(outbox.state.pending || outbox.state.backendMissing);
  // The sync line's last state, and whether it showed beside this receipt: once it goes, it stays, invisible, so the receipt's buttons stay still.
  const [shownSync, setShownSync] = useState(outbox.state);
  useEffect(() => { if (syncShown) setShownSync(outbox.state); }, [syncShown, outbox.state]);
  const [syncBesideReceipt, setSyncBesideReceipt] = useState(false);
  useEffect(() => { if (!receiptShown) setSyncBesideReceipt(false); else if (syncShown) setSyncBesideReceipt(true); }, [receiptShown, syncShown]);
  const passwordTill = session.kind !== 'api-key';
  const [deviceCashier, setDeviceCashier] = useState(() => loadDeviceCashier(session));
  const [deviceCashierFor, setDeviceCashierFor] = useState(() => deviceCashierPlace(session));
  if (deviceCashierFor !== deviceCashierPlace(session)) {
    setDeviceCashierFor(deviceCashierPlace(session));
    setDeviceCashier(loadDeviceCashier(session));
  }
  const chosenCashier = deviceCashierFor === deviceCashierPlace(session) ? deviceCashier : loadDeviceCashier(session);
  // M7 d3: the chosen cashier's permissions narrow what the screens show; screen only, the store enforces the key's own (ADR 0014 §4).
  const cashierPermissions = !passwordTill && chosenCashier ? chosenCashier.permissions : null;
  // d3: a Customers panel open when a cashier without ReadCustomer takes over closes with its door (screen only).
  if (customersOpen && !cashierHolds(cashierPermissions, 'ReadCustomer')) setCustomersOpen(false);
  // A device-key till uses its checked cashier's identifier, or the device name when none is chosen.
  const identity = tillIdentity(session, chosenCashier);
  const shownName = chosenCashier ? (chosenCashier.name || chosenCashier.identifier) : identity;
  const [probeRun, setProbeRun] = useState(0);
  const cashierCheck = useCashierCheckAdvertised(session, probeRun);
  const deviceSwitching = !passwordTill && cashierCheck === true;
  const [checkOpen, setCheckOpen] = useState(false);
  const actor = useMemo(() => ({ id: identity, name: identity }), [identity]);
  const readSettingsCapabilities = saleSettings.status === 'ready' ? saleSettings.capabilities : undefined;
  const taxContext = useMemo(() => saleSettings.status === 'ready' ? createTaxContext(taxProviderProps(saleSettings.settings)) : null, [saleSettings]);
  function resumeSale(orderId: string): void {
    setHealthOpen(false);
    setOrdersOpen(false);
    setOpenOrder(null);
    setOpenSaleId(orderId);
  }
  const { orders } = outbox;
  const reopenSale = orders && drafts && registerStore && taxContext ? async (orderId: string, options?: { withoutCoupons: true }): Promise<void> => {
    await reopenRefusedOrder(orderId, { orders, drafts, sessions: registerStore.sessions, closures: registerStore.closures,
      paymentMethods: tenderMethods,
      taxContext, capabilities: readSettingsCapabilities, taxClassOf: taxClassLookup(catalogue.products, connector.traits.product.getTaxClass),
      variantGone: variantGoneLookup(catalogue.loadedProducts ?? [], catalogue.loadedProducts !== null) }, options);
    resumeSale(orderId);
  } : undefined;
  // #1191, #1209: keep a blind closer blind from Close to Done, even across sign-out or reload.
  const liveBlind = useRegisterBlind(session, cashierPermissions);
  const closer = useCloserBlind(ordersDatabaseName(session), boundRegisterId, liveBlind);
  // The sale on screen, published by Sale (lib/live-sale.ts): its taken legs and parked sales' count on the session's Z.
  const liveSale = useRef<LiveSale | null>(null);
  const ownDrafts = useOwnedDrafts(drafts, outbox.orders, identity, liveSale);
  // The one register session hook for this store: the sale, the panel and the count share it.
  // currency (TallyUI #2475): a parked sale in another currency stays off this session's tender sums.
  const registerHook = useRegisterSession({
    sessions: registerStore?.sessions ?? null, movements: registerStore?.movements ?? null, closures: registerStore?.closures ?? null,
    commands: registerStore?.commands ?? null, orders: outbox.orders, register: registerStore?.sessions ?? null,
    refunds: registerStore?.refunds ?? null,
    capabilities: readSettingsCapabilities, storeKey: ordersDatabaseName(session), registerId: boundRegisterId,
    deviceName: session.kind === 'api-key' ? session.device ?? null : null,
    enabled: (readSettingsCapabilities?.register ?? 0) >= MIN_REGISTER, actor, timezone: TIMEZONE, softwareVersion: APP_VERSION, tenderInProgress,
    varianceThreshold: loadVarianceLimitMinor(),
    expectedCloseTime: loadCloseBy(boundRegisterId), blind: closer.blind,
    currency, drafts, liveSale: () => liveSaleView(liveSale),
    readStoreClock: async () => connector.storeClock?.(sessionContext(session)),
  });
  // #1102: remember which store epoch served each session this till opens.
  const register = useMemo(() => withCloserBlind(withSessionEpoch(registerHook, session), closer), [registerHook, session, closer]);
  const openSessionId = useOpenSessionId(register.session);
  // #332: the "approval needed again" card's button, only where the store has the approval route.
  const approvalSheet = useApprovalSheet({ session, register, capabilities: readSettingsCapabilities, units: storeUnits });
  const storeApproves = storeApprovesCloses(readSettingsCapabilities);
  const [registerOpen, setRegisterOpen] = useState(false);
  const [closuresOpen, setClosuresOpen] = useState(false);
  const [cashierOpen, setCashierOpen] = useState(false);
  useEffect(() => { if (cashierOpen) setProbeRun(run => run + 1); }, [cashierOpen]);
  useEffect(() => {
    const network = typeof window !== 'undefined' && typeof window.addEventListener === 'function' ? window : undefined;
    if (!network) return;
    const online = () => setProbeRun(run => run + 1);
    network.addEventListener('online', online);
    return () => network.removeEventListener('online', online);
  }, []);
  const [handOverOpen, setHandOverOpen] = useState(false);
  const [handOverTarget, setHandOverTarget] = useState<HandToRow | null>(null);
  const [savedVersion, setSavedVersion] = useState(0);
  const [handToError, setHandToRefusal] = useSaleRefusalLine();
  const [stopError, setStopRefusal] = useSaleRefusalLine();
  const [signOutError, setSignOutRefusal] = useSaleRefusalLine();
  const checkRun = useRef(0);
  const switching = useRef(false);
  const savedHere = useMemo(() => cashierOpen ? savedCashiers({ url: session.url, channelToken: session.channelToken }) : [], [cashierOpen, session.url, session.channelToken, savedVersion]);
  // What the sale leaves behind on a hand-over (switchWarnings): parked sales and the paid part of the sale in progress.
  const [saleHolds, setSaleHolds] = useState({ parkedSales: 0, paidMinor: 0 });
  const [supportOpen, setSupportOpen] = useState(false);
  // The session being counted or closed: once its closure (whose id is the session's) is written, it shows as the Z.
  const [closingSessionId, setClosingSessionId] = useState<string | null>(null);
  const { id: sessionId, status: sessionStatus } = register.session ?? {};
  const registerNotice = registerSyncNotice(registerOutbox.state, rejectedRegisterCommands, t,
    storeApproves && register.approvalNeeded ? (sessionStatus === 'open' ? 'panel' : !register.session ? 'here' : null) : null);
  useEffect(() => { if (sessionId && isClosingStatus(sessionStatus)) setClosingSessionId(sessionId); }, [sessionId, sessionStatus]);
  const closureShown = !!closingSessionId && register.lastClosure?.id === closingSessionId;
  const registerLoaded = registerWasRead(register);
  useEffect(() => { closer.follow(sessionStatus, closureShown, registerLoaded); }, [sessionStatus, liveBlind, closureShown, closer.pressed, registerLoaded]);
  // Settings refuses another register while this till holds its session, a closing one until its closure is written (lib/register-choice.ts holdsRegister).
  useEffect(() => { setTillHoldsSession(holdsRegister(sessionStatus, closureShown)); }, [sessionStatus, closureShown]);
  const registerPanelShown = registerOpen && sessionStatus === 'open';
  const registerNameWanted = registerPanelShown || (sessionStatus === 'open' && (cashierOpen || handOverOpen));
  // The side sheet's title, the cashier sheet's header and the hand-over (confirm and slip) name the bound register
  // (lib/register-choice.ts registerTitle); "Register" offline or unnamed.
  const [registerName, setRegisterName] = useState<string | undefined>();
  useEffect(() => {
    if (!registerNameWanted) return;
    let live = true;
    fetchRegisters(session).then(
      (rows) => { if (live) setRegisterName(registerTitle(rows, boundRegisterId)); },
      () => { if (live) setRegisterName(undefined); },
    );
    return () => { live = false; };
  }, [registerNameWanted, boundRegisterId, session]);
  const [listedRegisters, setListedRegisters] = useState<ListedRegister[]>([]);
  // The bar names the bound register only when the store lists more than one (lib/register-choice.ts headerPlace); re-read when this till's session or its unsent register commands change, so an open reaches the list.
  useEffect(() => {
    let live = true;
    fetchRegisters(session).then(
      (rows) => { if (live) setListedRegisters(rows); },
      () => { if (live) setListedRegisters([]); },
    );
    return () => { live = false; };
  }, [session, boundRegisterId, sessionStatus, registerOutbox.state.pending]);
  const place = headerPlace(listedRegisters, boundRegisterId, t);
  const printZ = async () => {
    const closure = register.lastClosure;
    if (!closure) return;
    await printLines(t('vendurepos.print_title.z_report', { number: closure.number }),
      zReportLines(closure, { store: storeLabel(session), currency, timezone: TIMEZONE, locale, printedAt: new Date().toISOString() }, t));
  };
  const zOnClose = useZOnClose({
    shownClosureId: closureShown && closingSessionId ? closingSessionId : null,
    print: printZ,
  });

  async function handleSignOut() {
    checkRun.current += 1;
    clearDeviceCashier();
    setPending(true);
    const result = await removeCatalogueDatabaseWithin();
    await logout(session);
    signOut();
    if (result === 'timed_out' && Platform.OS === 'web') {
      // A hung storage worker is recovered by a reload (ADR-061).
      window.location.reload();
    }
  }

  // ADR 0014 §5: park the open sale for the outgoing cashier.
  async function parkAndSignOut() {
    setSignOutRefusal(null);
    if (switching.current) return;
    switching.current = true;
    try {
      // The receipt is already stored, but a scan on it may have just started a new sale. park() reads the live sale.
      const refusal = ownDrafts ? await parkForSignOut(liveSale.current) : null;
      if (!receiptShown && refusal !== null) { setHandOverOpen(false); setSignOutRefusal(refusal); setCashierOpen(true); return; }
      await handleSignOut();
    } finally { switching.current = false; }
  }

  // ADR 0014 §5: the open sale is parked under the outgoing cashier first; a refused park keeps them signed in and says why.
  async function switchToNext() {
    if (switching.current) return;
    switching.current = true;
    try {
      const refusal = await switchCashier({
        sale: liveSale.current,
        prefill: { url: session.url, channelToken: session.channelToken, barcodeField: session.barcodeField, email: handOverTarget?.email },
        signOut: () => handleSignOut(),
      });
      if (refusal) { setHandOverOpen(false); setHandToRefusal(refusal); setCashierOpen(true); }
    } finally {
      switching.current = false;
    }
  }

  // ADR 0014 §2: a device-key till sells as a cashier whose own password the store checked; the key keeps every request.
  async function checkAndSwitch(username: string, password: string): Promise<CashierCheckFailure | null> {
    const run = ++checkRun.current;
    const result = await checkCashier(sessionContext(session), username, password);
    if (run !== checkRun.current) return null;
    if (!result.ok) return result.code;
    if (switching.current) return 'failed';
    switching.current = true;
    try {
      const refusal = await parkForSwitch(liveSale.current);
      if (run !== checkRun.current) return null;
      if (refusal !== null) { setCheckOpen(false); setHandOverTarget(null); setHandToRefusal(refusal); setCashierOpen(true); return null; }
      const now = new Date();
      setDeviceCashier(saveDeviceCashier(session, result.cashier, now));
      recordCheckedCashier({ url: session.url, channelToken: session.channelToken }, result.cashier.identifier, result.cashier.name, now);
      setCheckOpen(false); setHandOverTarget(null);
      return null;
    } finally { switching.current = false; }
  }

  async function stopCashier(): Promise<void> {
    setStopRefusal(null);
    if (switching.current) return;
    switching.current = true;
    try {
      const refusal = await parkForSwitch(liveSale.current);
      if (refusal !== null) { setStopRefusal(refusal); return; }
      clearDeviceCashier();
      setDeviceCashier(null);
      setCashierOpen(false);
    } finally { switching.current = false; }
  }

  // #975 (Front desk, 2026-12-14): session end and register close end the chosen cashier like Stop. A refused park does not keep them chosen.
  async function endChosenCashier(): Promise<void> {
    checkRun.current += 1;
    setCheckOpen(false); setHandOverTarget(null);
    await parkForSwitch(liveSale.current);
    clearDeviceCashier();
    setDeviceCashier(null);
    setCashierOpen(false);
  }

  const previousSessionEnded = useRef(false);
  const previousSessionStatus = useRef<typeof sessionStatus>(undefined);
  // #975 review: fire on the transition only, so a close by a checked cashier keeps closedBy and the blind count, "back to selling" keeps the cashier, and a cashier checked after the session ended or the register closed stays chosen.
  useEffect(() => {
    const previous = previousSessionEnded.current;
    previousSessionEnded.current = sessionEnded;
    if (sessionEnded && !previous && chosenCashier !== null) void endChosenCashier();
  }, [sessionEnded, chosenCashier]);
  useEffect(() => {
    const previous = previousSessionStatus.current;
    previousSessionStatus.current = sessionStatus;
    if (previous === 'counting' && sessionStatus !== 'counting' && sessionStatus !== 'open' && chosenCashier !== null) void endChosenCashier();
  }, [sessionStatus, chosenCashier]);

  const signOutLocked = signOutLockReason({ saving, savesInFlight: outbox.savesInFlight, closing: register.closing, holdsPayment: heldPayment }, t);

  // The sale would be lost after the press with whatever it took meanwhile, so it goes at once (#508).
  if (pending) return <SigningOut />;
  // An order store that can't open would lose the next sale at tender, so replace the sale instead of showing it.
  if (storageFailure) return <StorageFailure {...storageFailure} />;

  const store = storeLabel(session);
  const syncProps = { lastSyncedAt: catalogue.lastSyncedAt, outboxes: [outbox, registerOutbox] };
  const sync = <SyncNowControl {...syncProps} />;
  const closeCoveringPanels = () => { setOrdersOpen(false); setReportsOpen(false); setCustomersOpen(false); setProductsOpen(false); setHealthOpen(false); setRegisterOpen(false); setClosuresOpen(false); setCashierOpen(false); setHandOverOpen(false); setSupportOpen(false); setNotificationsOpen(false); setSettingsOpen(false); if (checkOpen) { checkRun.current += 1; setCheckOpen(false); setHandOverTarget(null); } };
  // A scan (onClosePanels) and the rail's Sale tap close what covers the sale and drop the open order (Front desk, 2026-11-15).
  const closePanels = () => { closeCoveringPanels(); setOpenOrder(null); };
  const navigate = (id: string) => {
    if (id === 'settings') { setProductsOpen(false); setOrdersOpen(false); setReportsOpen(false); setCustomersOpen(false); setHealthOpen(false); setOpenOrder(null); setSettingsOpen((open) => !open); }
    else if (id === 'support') setSupportOpen(true);
    else if (id === 'notifications') setNotificationsOpen(true);
    else if (id === 'products') { setOrdersOpen(false); setReportsOpen(false); setCustomersOpen(false); setHealthOpen(false); setSettingsOpen(false); setOpenOrder(null); setProductsOpen((open) => !open); }
    else if (id === 'orders') { setProductsOpen(false); setReportsOpen(false); setCustomersOpen(false); setHealthOpen(false); setSettingsOpen(false); setOpenOrder(null); setOrdersOpen((open) => !open); }
    else if (id === 'customers') { setProductsOpen(false); setOrdersOpen(false); setReportsOpen(false); setHealthOpen(false); setSettingsOpen(false); setOpenOrder(null); setCustomersOpen((open) => !open); }
    else if (id === 'reports') { setProductsOpen(false); setOrdersOpen(false); setCustomersOpen(false); setHealthOpen(false); setSettingsOpen(false); setOpenOrder(null); setReportsOpen((open) => !open); }
    else if (id === 'health') { setProductsOpen(false); setOrdersOpen(false); setReportsOpen(false); setCustomersOpen(false); setSettingsOpen(false); setOpenOrder(null); setHealthOpen((open) => !open); }
    else if (id === 'register') setRegisterOpen(true);
    else closePanels();
  };
  const saleHidden = ordersOpen || reportsOpen || customersOpen || productsOpen || healthOpen || settingsOpen;
  // The catalogue foot needs room for the store, last sync, Sync now and the product count.
  const catalogueFootFits = width >= 192 * unit;
  // In v2's wide layout the bar heads the cart. The tender, receipt and panels keep it on top.
  const barInCart = !framePhone && catalogueFootFits && saleSettings.status === 'ready' && !saleHidden && !tenderInProgress && !receiptShown;
  const storeText = (className: string) => (
    <Text testID="signed-in-store" numberOfLines={1} className={className}>
      {t('vendurepos.till_screen.signed_in_to', { store })}
    </Text>
  );
  const storeStatus = framePhone ? null : (
    <>
      {storeText('min-w-0 max-w-[45%] shrink text-xs text-muted-foreground')}
      {sync}
    </>
  );
  // The bar and its notes: one row on screen, none on paper. The bar's built-in Register door is hidden for ours, which
  // keeps today's rule (an open session) and the `register-open-panel` id the e2e specs press; TallyUI fixes its id.
  const registerBar = (
    <View dataSet={{ print: 'hide' }}>
      <RegisterBar register={register} registerId={boundRegisterId} multiRegister={place.multiRegister} registerName={place.registerName} storeName="VendurePOS"
        // The bar reads Offline for both offline and degraded connections.
        online={!offline}
        onOpenPanel={() => setRegisterOpen(true)} cashier={{ name: shownName, onPress: () => setCashierOpen(true) }}
        className="[&_[data-testid=register-bar-open-panel]]:hidden"
        syncStatus={<>
          {barInCart ? null : storeStatus}
          {sessionStatus === 'open' ? (
            <Button testID="register-open-panel" variant="ghost" size="sm" className="px-2" accessibilityLabel={t('vendurepos.till_screen.open_register_panel')}
              onPress={() => setRegisterOpen(true)}>
              <Text className={register.overdue ? 'text-warning' : undefined}>{t('vendurepos.till_screen.register_button')}</Text>
            </Button>
          ) : null}
        </>} />
      {closingWaiting || outbox.state.rejected ? (
        <HStack className="flex-wrap items-center border-b border-border px-3 py-1" space="sm">
          {closingWaiting ? (
            <Text testID="register-closing-pending" className="text-xs text-muted-foreground">{t('vendurepos.till_screen.closing_waiting', { count: closingWaiting })}</Text>
          ) : null}
          {outbox.state.rejected ? (
            <Button testID="orders-rejected" variant="ghost" size="sm" className="h-7 px-2" onPress={() => { setOrdersScope('till'); setSettingsOpen(false); setOrdersOpen(true); }}>
              <Text className="text-xs text-muted-foreground">
                {t('vendurepos.till_screen.orders_attention', { count: outbox.state.rejected })}
              </Text>
            </Button>
          ) : null}
        </HStack>
      ) : null}
    </View>
  );

  const storeMoneyText = saleSettings.status !== 'store_money' ? null : saleSettings.reason === 'precision' && saleSettings.money
    ? t('vendurepos.till_screen.store_precision', { ...saleSettings.money, digits: minorUnitDigits(saleSettings.money.currency) })
    : t('vendurepos.till_screen.store_money_changed');
  const panelStoreMoney = saleSettings.status === 'store_money'
    ? <Text testID="panel-store-money" className="p-4 text-sm text-muted-foreground">{storeMoneyText}</Text> : null;
  return (
    // A printed receipt is the receipt alone: the till's chrome carries print: 'hide' (lib/sale-receipt.tsx), and the
    // rail, which takes no dataSet, is hidden by the shell's print variant.
    <CashierPermissionsContext.Provider value={cashierPermissions}>
    <AppShell navItems={tillNavItems(tillNavEntries({ ordersShown: outbox.orders !== null, customersShown: customersShown && cashierHolds(cashierPermissions, 'ReadCustomer'), registerShown: sessionStatus === 'open',
      rejected: outbox.state.rejected ?? 0, notices: notices.length, unreadErrors }, t))} activeId={activeTillNav({ ordersOpen, productsOpen, customersOpen, reportsOpen, healthOpen, registerOpen: registerPanelShown, notificationsOpen, settingsOpen })}
      onNavigate={navigate} registerBar={barInCart ? null : registerBar} className="print:[&>[data-testid=nav-rail]]:hidden"
      navFooter={<Text testID="nav-version" className="text-xs text-muted-foreground">{`v${APP_VERSION}`}</Text>}>
    <VStack className="flex-1 bg-background">
      <Stack.Screen options={{ headerShown: false }} />
      <CashierSheet open={cashierOpen} onOpenChange={(next) => { setCashierOpen(next); if (!next) { setHandToRefusal(null); setStopRefusal(null); setSignOutRefusal(null); } }} name={shownName} store={store} registerName={registerName} locked={signOutLocked}
        onTillSince={onTillSince(session, chosenCashier)}
        onStopCashier={!passwordTill && chosenCashier !== null ? stopCashier : undefined} stopError={stopError || undefined}
        handTo={(passwordTill && sessionStatus === 'open') || deviceSwitching ? {
          rows: handToRows(savedHere, passwordTill ? session.email : identity, allParked),
          // The till's online signal (as the register bar's): the browser's, read at render. No switching offline (ADR 0014 §8).
          offline: typeof navigator !== 'undefined' && navigator.onLine === false,
          onHandTo: (row) => { setHandToRefusal(null); setStopRefusal(null); setSignOutRefusal(null); setHandOverTarget(row); setCashierOpen(false); if (sessionStatus === 'open') setHandOverOpen(true); else setCheckOpen(true); },
          onForget: (row) => { forgetCashier({ url: session.url, channelToken: session.channelToken }, row.email); setSavedVersion((version) => version + 1); },
          onAnotherAccount: () => { setHandToRefusal(null); setStopRefusal(null); setSignOutRefusal(null); setHandOverTarget(null); setCashierOpen(false); if (sessionStatus === 'open') setHandOverOpen(true); else setCheckOpen(true); },
          error: handToError || undefined,
        } : undefined}
        onHandOver={sessionStatus === 'open' ? () => { setHandToRefusal(null); setStopRefusal(null); setSignOutRefusal(null); setCashierOpen(false); setHandOverOpen(true); } : undefined}
        openedAt={register.session?.status === 'open' ? register.session.opened_at_gmt : null} pending={pending} onSignOut={parkAndSignOut} signOutError={signOutError || undefined}>
        <CashierShift register={register} currency={currency} onClosing={() => setCashierOpen(false)}
          orders={outbox.orders} refunds={registerStore?.refunds ?? null} cashierRef={identity} timezone={TIMEZONE} />
        <RegisterSwitchRows session={session} store={store} held={holdsRegister(sessionStatus, closureShown)}
          onSwitched={() => setBoundRegisterId(mintBoundRegisterId(defaultStore()))} />
        <ClosureHistory units={storeUnits} closures={registerStore?.closures ?? null} session={session} register={register} registerId={boundRegisterId} storeKey={ordersDatabaseName(session)} store={store} currency={currency} timezone={TIMEZONE} open={closuresOpen} onOpenChange={setClosuresOpen} />
        {framePhone ? sync : null}
      </CashierSheet>
      {handOverOpen && sessionStatus === 'open' ? (
        <HandOverConfirm register={register} outbox={summarizeOutboxHealth(outbox.state, registerOutbox.state)} {...saleHolds}
          store={store} registerName={registerName} currency={currency} timezone={TIMEZONE} cashier={identity} disabled={pending || !!signOutLocked}
          targetName={passwordTill || deviceSwitching ? handOverTarget?.name : undefined}
          onCancel={() => { setHandOverOpen(false); setHandOverTarget(null); }} onSignOut={passwordTill ? switchToNext : deviceSwitching ? () => { setHandOverOpen(false); setCheckOpen(true); } : parkAndSignOut} />
      ) : null}
      <CashierCheckSheet open={checkOpen} username={handOverTarget?.email ?? ''} name={handOverTarget?.name ?? null}
        onCancel={() => { checkRun.current += 1; setCheckOpen(false); setHandOverTarget(null); }} check={checkAndSwitch} />
      <SupportSheet open={supportOpen} onOpenChange={setSupportOpen} version={APP_VERSION} />
      <NotificationsSheet open={notificationsOpen} onOpenChange={setNotificationsOpen} notices={notices} />
      {/* Shown only while there is something to report: like the WCPOS v2 till, an up-to-date till has no sync line. */}
      {/* Keep the receipt's buttons still when the sync line goes. */}
      {syncShown || (receiptShown && syncBesideReceipt && !saleHidden) ? (
        <View testID={syncShown ? 'sync-status' : 'sync-status-space'} dataSet={{ print: 'hide' }}
          pointerEvents={syncShown ? 'auto' : 'none'} aria-hidden={!syncShown} accessibilityElementsHidden={!syncShown}
          importantForAccessibility={syncShown ? 'auto' : 'no-hide-descendants'}
          className={syncShown ? 'border-b border-border' : 'border-b border-border opacity-0'}>
          <SyncStatus state={syncShown ? outbox.state : shownSync} pluginName={PLUGIN_NAME} />
        </View>
      ) : null}
      {sessionEnded ? (
        <View testID="sign-in-again" className="border-b border-border px-4 py-2">
          <SignInAgain session={session} accessRefused={refusedAccess} onSignedIn={(next) => { sessionRef.current = next; void outbox.flush(); void registerOutbox.flush(); }} />
        </View>
      ) : null}
      {notice ? (
        <HStack dataSet={{ print: 'hide' }} className="items-center border-b border-border px-4 py-2" space="sm">
          <Text testID="orders-notice" className="flex-1 text-sm text-muted-foreground">{notice}</Text>
          {/* The outbox pauses a refused batch until the next flush; a new sale's flush sends it too. */}
          {outbox.state.refused && outbox.state.refused.status !== 403 && !outbox.state.authRequired ? (
            <Button testID="orders-send-again" variant="secondary" size="sm" disabled={outbox.state.sending}
              onPress={() => void outbox.flush()}>
              <Text>{t('vendurepos.till_screen.send_again')}</Text>
            </Button>
          ) : null}
        </HStack>
      ) : null}
      {storeNotice !== null ? (
        <HStack dataSet={{ print: 'hide' }} className="items-center border-b border-border px-4 py-2" space="sm">
          <Text testID="store-epoch-notice" className="flex-1 text-sm text-muted-foreground">{storeNotice}</Text>
        </HStack>
      ) : null}
      {registerNotice ? (
        <HStack dataSet={{ print: 'hide' }} className="items-center border-b border-border px-4 py-2" space="sm">
          <Text testID="register-sync-notice" className="flex-1 text-sm text-muted-foreground">{registerNotice}</Text>
          {droppable.length > 0 && registerStore ? <Button testID="register-drop-open" variant="secondary" size="sm" onPress={() => setDropOpen(true)}>
            <Text>{t('vendurepos.register_drop.review')}</Text>
          </Button> : null}
        </HStack>
      ) : null}
      {registerStore ? <DropCommandsSheet session={session} commands={registerStore.commands} sessions={registerStore.sessions}
        open={dropOpen} rows={droppable} cashierRef={identity} currency={currency}
        registerName={(id) => id === boundRegisterId && registerName ? registerName : id} onClose={() => setDropOpen(false)} /> : null}
      <View className="flex-1">
        {/* In the page flow the toast starts where the till's own toasts are measured from, whatever rows show above.
            top-28 plus its own top-4 puts it below them, except a pay-back toast that lists several card refunds, which is taller. */}
        <View testID="connectivity-anchor" pointerEvents="box-none" dataSet={{ print: 'hide' }} className="relative z-50 h-0">
          <View pointerEvents="box-none" className="absolute inset-x-0 top-28">
            <ConnectivityToast state={connectivity} />
          </View>
        </View>
      {ordersOpen ? panelStoreMoney ?? (
        <VStack testID="orders-panel" className="flex-1">
          {openOrder ? <OrderSheet session={session} row={openOrder} timezone={TIMEZONE} onClose={() => setOpenOrder(null)} onRetry={retry}
            capabilities={readSettingsCapabilities} refunds={refunds} onMarkHandled={(id) => outbox.markAttentionHandled(id)}
            onReopen={reopenSale ? (orderId) => reopenSale(orderId) : undefined} footer={(order, reload, stale) => <RefundSheet key={order.id} order={order} stale={stale}
            session={session} cashierRef={identity} cashierCheckId={chosenCashier?.checkId} refunds={registerStore?.refunds ?? null} registerSession={register.session} deviceId={registerId}
            openSessionId={openSessionId} capabilities={readSettingsCapabilities} onRefunded={reload} onReload={reload} />}
            receipt={(order, back) => <OrderReceipt order={order} store={receiptStore} pricesIncludeTax={session.settings.pricesIncludeTax} moneyPrecision={sessionMoneyPrecision(session)} onBack={back}
              capabilities={readSettingsCapabilities} context={sessionContext(session)} paymentMethods={tenderMethods} />} /> : null}
          <View className="flex-1" style={openOrder ? { display: 'none' } : undefined}>
            {/* OrdersList and the panel's count read the connector's discountsAreTaxedRows from this provider. */}
            <ConnectorProvider connector={connector}>
              <OrdersPanel session={session} timezone={TIMEZONE} scope={ordersScope} onScopeChange={setOrdersScope}
                paymentMethods={tenderMethods}
                till={{ orders: outbox.recent, onRetry: retry, stuck: outbox.state.stuck, onReopen: reopenSale, onResume: saleSettings.status === 'ready' ? resumeSale : undefined,
                  takeOver: { orders: outbox.orders, sessions: registerStore?.sessions ?? null, commands: registerStore?.commands ?? null } }}
                registerId={boundRegisterId} cashier={identity} onOpen={setOpenOrder} />
            </ConnectorProvider>
          </View>
        </VStack>
      ) : null}
      {reportsOpen ? panelStoreMoney ?? <ReportsPanel units={storeUnits} session={session} orders={outbox.orders} refunds={registerStore?.refunds ?? null} currency={currency}
        collections={collections}
        products={catalogue.products} traits={catalogue.connector.traits.product}
        onOpenOrders={() => { setReportsOpen(false); setOrdersOpen(true); }}
        onOpenOrder={(id) => { setReportsOpen(false); setOrdersOpen(true); setOpenOrder({ id }); }}
        closures={registerStore && boundRegisterId ? <ClosureList units={storeUnits} view="table" closures={registerStore.closures} session={session} registerId={boundRegisterId}
          storeKey={ordersDatabaseName(session)} store={store} currency={currency} timezone={TIMEZONE} blind={register.blind} active actor={actor} ownSession={register.session} /> : undefined}
        timezone={TIMEZONE} drawer={<ReportsDrawerCard register={register} currency={currency} cashier={identity}
          onPrintXReport={() => printXReport(register, { units: storeUnits, store, storeSession: session, currency, timezone: TIMEZONE, locale, actor, t })}
          onOpenRegister={() => setRegisterOpen(true)} />} /> : null}
      {customersOpen ? panelStoreMoney ?? <CustomersPanel session={session} timezone={TIMEZONE} onOpenOrder={row => { setCustomersOpen(false); setOrdersOpen(true); setOpenOrder(row); }} /> : null}
      {productsOpen ? panelStoreMoney ?? <ProductsPanel products={catalogue.products} traits={shownTraits} currency={currency} session={session} searchText={catalogue.searchText} productEdit={catalogue.connector.productEdit} /> : null}
      {healthOpen ? panelStoreMoney ?? <StoreHealthPanel
        session={session}
        attention={attentionRows(outbox.recent, outbox.state.stuck, t, connector.discountsAreTaxedRows === true, refunds)}
        onMarkHandled={(id) => outbox.markAttentionHandled(id)}
        onReopen={reopenSale ? (orderId) => reopenSale(orderId) : undefined}
        onRetry={retry}
        onOpen={(order) => { setHealthOpen(false); setOrdersOpen(true); setOpenOrder(order); }}
        onViewLog={() => { setHealthOpen(false); setSettingsSection('sync-log'); setSettingsOpen(true); }}
        ready={readyToSell({ catalogueSynced: !!catalogue.lastSyncedAt, signedOut: sessionEnded, settingsReady: saleSettings.status === 'ready', ordersOpen: outbox.orders !== null }, t)}
        waiting={changesWaiting(outbox.state, registerOutbox.state)} productCount={catalogue.products.length}
        variantCount={catalogue.products.reduce((total, product) => total + (Array.isArray(product.variants) ? product.variants.length : 0), 0)} catalogueSynced={!!catalogue.lastSyncedAt}
        collections={{ products: catalogue.productsCollection, orders: outbox.orders, refunds: registerStore?.refunds ?? null, parked: drafts, closures: registerStore?.closures ?? null }}
        onCheckNow={() => syncNow([outbox, registerOutbox], refreshCatalogue)}
        redownloading={catalogue.redownloading}
        onRedownload={async () => {
          const result = await catalogue.redownload();
          // A hung storage worker is recovered by a reload (ADR-061).
          if (result === 'timed_out' && Platform.OS === 'web') window.location.reload();
        }} /> : null}
      {settingsOpen ? <SettingsPanel session={session} onClose={() => setSettingsOpen(false)} tillUpdatesPending={registerOutbox.state.pending} customerDisplay={customerDisplay}
        cardReaderMethodIds={readerMethodIds}
        initialCard={settingsCard}
        initialSection={settingsSection} /> : null}
      {/* Hidden, never unmounted, while the orders panel shows: the cart, tender or receipt in progress is kept. */}
      <View className="flex-1" style={saleHidden ? { display: 'none' } : undefined}>
        <ConnectorProvider connector={connector} traitContext={traitContext} stockOverlay={stockOverlay} stockOverlayAsOf={stockOverlayAsOf}>
          {saleSettings.status === 'ready' ? (
            <CurrencyProvider currencyCode={saleSettings.settings.currency}>
              <TaxProvider {...taxProviderProps(saleSettings.settings)}>
                <Sale units={storeUnits} session={session} identity={identity} cashierCheckId={chosenCashier?.checkId} canTakeOver={passwordTill || chosenCashier !== null} parkedByCashier={passwordTill || deviceSwitching || chosenCashier !== null || (session.kind === 'api-key' && cashierCheck === null)} capabilities={saleSettings.capabilities} catalogue={catalogue}
                  cartHead={barInCart ? registerBar : null}
                  catalogueFoot={barInCart ? <HStack className="flex-wrap items-center" space="sm">
                    <SyncNowControl {...syncProps} above={storeText('text-xs text-muted-foreground')} />
                  </HStack> : null}
                  tenderMethods={tenderMethods}
                  offline={offline}
                  shippingMethods={shippingMethods}
                  receiptStore={receiptStore}
                  collections={collections} shownTraits={shownTraits}
                  openSaleId={openSaleId} onOpenSale={() => setOpenSaleId(null)}
                  taxClasses={chargeTaxClasses(saleSettings.settings.taxRateCodes)}
                  outbox={outbox} refunds={refunds} drafts={ownDrafts} onSaving={setSaving} onHeldPayment={setHeldPayment} register={register} boundRegisterId={boundRegisterId}
                  onOpenOrder={(id) => { setOrdersOpen(true); setOpenOrder({ id }); }}
                  countRegisterName={registerTitle(listedRegisters, boundRegisterId)}
                  onCloseAndPrint={Platform.OS === 'web' && !register.blind ? zOnClose.request : undefined}
                  liveSale={liveSale} onHolds={setSaleHolds}
                  onRebindRegister={() => setBoundRegisterId(rebindRegister(defaultStore()))}
                  registerReady={!!registerStore} onTender={setTenderInProgress} onReceipt={setReceiptShown} panelOpen={ordersOpen || reportsOpen || customersOpen || productsOpen || healthOpen || settingsOpen || registerPanelShown || closuresOpen || cashierOpen || handOverOpen || supportOpen || notificationsOpen || checkOpen}
                  onClosePanels={closePanels} settingsOpen={settingsOpen}
                  onSettingsCard={(card) => { setProductsOpen(false); setOrdersOpen(false); setReportsOpen(false); setCustomersOpen(false); setHealthOpen(false); setOpenOrder(null); setSettingsSection('general'); setSettingsCard(card); setSettingsOpen(true); }}
                  onCardReaderSettings={() => { setProductsOpen(false); setOrdersOpen(false); setReportsOpen(false); setCustomersOpen(false); setHealthOpen(false); setOpenOrder(null); setSettingsSection('card-readers'); setSettingsCard(undefined); setSettingsOpen(true); }}
                  registerClosing={isClosingStatus(sessionStatus) || register.closing || closureShown}
                  overSheet={closureShown} customerDisplay={customerDisplay?.service ?? null} />
              </TaxProvider>
            </CurrencyProvider>
          ) : catalogue.refusal ? (
            // A refused session or account fails the settings reads too: the catalogue's notice says why.
            <Text className="p-4 text-sm text-muted-foreground">{catalogue.error}</Text>
          ) : saleSettings.status === 'store_money' ? (
            <Text testID="sale-settings-store-money" className="p-4 text-sm text-muted-foreground">
              {storeMoneyText}
            </Text>
          ) : saleSettings.status === 'plugin' ? (
            // Below order.create 4 a discounted sale would lose the net-discount rule: no sale until the plugin is updated.
            <Text testID="sale-settings-plugin" className="p-4 text-sm text-muted-foreground">
              {t('vendurepos.till_screen.plugin_missing')}
            </Text>
          ) : saleSettings.status === 'retrying' ? (
            // No sale on guessed settings: the cart waits until both reads succeed.
            <Text testID="sale-settings-retrying" className="p-4 text-sm text-muted-foreground">{t('vendurepos.till_screen.settings_retrying')}</Text>
          ) : <Text className="p-4 text-sm text-muted-foreground">{t('vendurepos.till_screen.settings_loading')}</Text>}
        </ConnectorProvider>
      </View>
      </View>
      {/* Dialogs, drawn through the root PortalHost. */}
      {/* Mounted only while open, so a scan that closes it closes a cash-movement sheet within it for good. */}
      {registerPanelShown ? <RegisterPanel register={register} currency={currency} open onOpenChange={setRegisterOpen} presentation="side" storeName={store} registerName={registerName}
        reapprove={storeApproves ? approvalSheet.reapprove : undefined}
        onPrintXReport={() => printXReport(register, { units: storeUnits, store, storeSession: session, currency, timezone: TIMEZONE, locale, actor, t })} /> : null}
      {approvalSheet.dialog}
      {closureShown && register.lastClosure ? (
        <>
          <ClosureSheet register={register} currency={currency} paymentMethods={tenderMethods} onPrint={zOnClose.printAgain} onDone={() => { closer.done(); setClosingSessionId(null); }} />
          {/* Drawn after the sheet, so above it: the store's figures may lag this Z until these orders are sent. */}
          {register.lastClosure.unsynced_count > 0 || register.blind || zOnClose.failed ? (
            <Portal name="closure-unsynced">
              <View className="fixed left-1/2 top-4 z-50 -translate-x-1/2 rounded-md border border-border bg-background px-4 py-2">
                <VStack>
                  {register.lastClosure.unsynced_count > 0 ? <Text testID="closure-unsynced">{unsyncedNote(register.lastClosure.unsynced_count, t)}</Text> : null}
                  {zOnClose.failed ? <Text testID="closure-print-failed" role="alert">{t('vendurepos.closure_print.failed')}</Text> : null}
                  {/* A blind cashier sees what they counted, never the expected figure or the variance (Front desk ruling, 2026-11-21). */}
                  {register.blind ? <Text testID="closure-blind-counted">{blindClosureText(register.lastClosure.counted.cash ?? 0, currency, t)}</Text> : null}
                </VStack>
              </View>
            </Portal>
          ) : null}
        </>
      ) : null}
    </VStack>
    </AppShell>
    </CashierPermissionsContext.Provider>
  );
}

function SigningOut() {
  const t = useAppT();
  return (
    <VStack className="flex-1 items-center justify-center bg-background p-6">
      <Text testID="signing-out" role="status">{t('vendurepos.till_screen.signing_out')}</Text>
    </VStack>
  );
}

function StorageFailure({ error }: { error: unknown }) {
  const t = useAppT();
  return (
    <VStack className="flex-1 items-center justify-center bg-background p-6" space="md">
      <Text testID="storage-failure" accessibilityRole="alert">{orderStoreFailureMessage(error, t)}</Text>
      {Platform.OS === 'web' ? (
        <Button testID="storage-failure-reload" onPress={() => window.location.reload()}><Text>{t('vendurepos.till_screen.reload')}</Text></Button>
      ) : null}
      <Text testID="storage-failure-detail" selectable className="text-sm text-muted-foreground">{errorDetail(error)}</Text>
    </VStack>
  );
}

/** The one outbox notice the header shows, the most pressing first; undefined when there is none. */
function outboxNotice({ authRequired, refused }: OutboxState, t: AppT): string | undefined {
  if (authRequired) return t('vendurepos.till_screen.sign_in_refused');
  if (refused?.status === 403) return t('vendurepos.till_screen.account_refused');
  if (refused) return t('vendurepos.till_screen.orders_refused', { reason: refused.reason });
}

function Sale({
  cartHead, catalogueFoot, offline,
  countRegisterName, onCloseAndPrint, identity, cashierCheckId, parkedByCashier, canTakeOver,
  session, units, capabilities, catalogue, outbox, onSaving, onHeldPayment, register, boundRegisterId, registerReady, onTender, onReceipt, panelOpen, onClosePanels,
  registerClosing, overSheet, drafts, taxClasses, onRebindRegister, onHolds, settingsOpen, customerDisplay,
  onSettingsCard, onCardReaderSettings, tenderMethods, shippingMethods, receiptStore, liveSale, openSaleId, onOpenSale, collections, shownTraits, refunds, onOpenOrder,
}: {
  /** The register bar above the cart while selling on a wide till. */
  cartHead: ReactNode;
  /** The store and sync controls beside the catalogue tally when the bar heads the cart. */
  catalogueFoot: ReactNode;
  session: Session; units: VendureMoneyUnits | null; capabilities?: ServerCapabilities; catalogue: ReturnType<typeof useCatalogue>;
  identity: string; parkedByCashier: boolean; canTakeOver: boolean;
  /** The store's password check behind `identity`; absent under the device name and from a store that gives no id. */
  cashierCheckId?: string;
  /** The store's tender methods, shared with the Card readers section. */
  tenderMethods: PaymentMethodDescriptor[] | undefined;
  /** The register bar reads Offline. */
  offline: boolean;
  shippingMethods: ReturnType<typeof useShippingMethods>;
  receiptStore: ReceiptStore;
  /** Opens Settings at Card readers from the tender's reader line. */
  onCardReaderSettings(): void;
  /** The one collections read lives in SignedInCatalogue so the Products panel shares it. */
  collections: CollectionImage[] | null; shownTraits: ProductTraits<any>;
  outbox: UseOrderOutboxResult; onSaving(saving: boolean): void; onHeldPayment(held: boolean): void; register: ReturnType<typeof useRegisterSession>;
  drafts: RxCollection | null;
  /** The till's refund records; the count warns about the ones still waiting (#1328). */
  refunds: readonly PosRefund[];
  /** Opens a waiting refund's order once the count has gone back to selling. */
  onOpenOrder(orderId: string): void;
  /** The draft requested from a refused order's Reopen or Resume action. */
  openSaleId: string | null;
  /** Clears the request once the sale starts switching to that draft. */
  onOpenSale(): void;
  taxClasses: { id: string; label: string }[];
  boundRegisterId: string; registerReady: boolean; onTender(inProgress: boolean): void;
  /** The bound register's name for the close count's title (lib/register-choice.ts registerTitle). */
  countRegisterName?: string;
  onCloseAndPrint?(sessionId: string): void;
  /** Reports whether the sale's receipt is shown (the catalogue hides it under a full panel). */
  onReceipt(shown: boolean): void;
  onRebindRegister(): void;
  onHolds(holds: { parkedSales: number; paidMinor: number }): void;
  /** The Orders or the Register panel (and any cash-movement sheet in it) covers the sale. */
  panelOpen: boolean; onClosePanels(): void;
  /** The Settings panel covers the sale: no scan reaches it, and its close re-reads the till's settings. */
  settingsOpen: boolean;
  /** Opens Settings › General at a card: the cart header's sliders (v2 04h) and the product pane's (v2 02f) */
  onSettingsCard(card: SettingsCardId): void;
  /** The register is counting, closing or showing its Z. */
  registerClosing: boolean;
  /** The Z sheet shows: the scan notice goes over it. */
  overSheet: boolean;
  /** The paired displays' service: each one shows this sale (P9.8c-2b). */
  customerDisplay: TillDisplayService | null;
  /** Where this sale is published for the register's live-sale count. */
  liveSale: LiveSaleRef;
}) {
  const t = useAppT();
  const locale = useDateLocale();
  const methodTitle = useCallback((method: string) => tenderLabel(method, t), [t]);
  const { connector, products, lastSyncedAt, error, stockOverlayAsOf } = catalogue;
  const [shownCount, setShownCount] = useState<number | null>(null);
  const { tableColumns, ...catalogueView } = useCatalogueView(settingsOpen);
  const catalogueFilters = useCatalogueFilters(settingsOpen);
  const categories = useCollectionCategories(products, shownTraits, collections);
  const facetPills = useFacetTermPills(session, shownTraits, products);
  // v2's POS table columns (CHECKLIST 1.9b), as chosen in Settings › General › Products, over the same public-collection traits
  // as the catalogue, so a private collection never shows under a product's name (#667).
  const traitContext = useTraitContext();
  const productColumns = useMemo(() => posProductColumns(facetPills.traits, traitContext, tableColumns), [facetPills.traits, traitContext, tableColumns]);
  const approvalSheet = useApprovalSheet({ session, register, capabilities, units });
  const receiptContext = useMemo(() => sessionContext(session), [session]);
  const couponInputs = useRef({ context: receiptContext, units, t });
  couponInputs.current = { context: receiptContext, units, t };
  const discountCodes = useMemo(() => createTillDiscountCodes(() => couponInputs.current), []);
  const [tenderDrawer, setTenderDrawer] = useState<string | null>(null);
  // The sale's register: the drawer its tender pinned (pay-gate), else the bound one (Front desk, 2026-11-20).
  const saleRegisterId = tenderDrawer ?? boundRegisterId;
  // TallyUI 6.18.0 (#1899): a reopened sale's gone line loses its mark once the loaded catalogue sells it again.
  const variantGone = useMemo(() => saleVariantGone(catalogue.loadedProducts), [catalogue.loadedProducts]);
  const saleOrder = useRef<ReturnType<typeof useSale>['order'] | undefined>(undefined);
  const terminalFind = useTerminalFind(session, capabilities);
  const drivers = usePaymentDrivers(session, () => saleOrder.current, terminalFind);
  // The session's orders go to its own store's outbox, each stamped with the register session it was taken in.
  const sale = useSale(session.settings, {
    discountCodes,
    registerId: saleRegisterId, cashierRef: identity, cashierCheckId, capabilities, session: register.saleSession,
    paymentMethods: tenderMethods,
    // TallyUI#2466: check restored card legs with the store.
    restartLookup: tenderMethods ? { drivers, methods: tenderMethods } : undefined,
    onSaleCompleted: session.url === DEMO_STORE_ORIGIN ? withDemoSaleEvent(outbox.record) : outbox.record,
    isStored: outbox.isStored, drafts: drafts ?? undefined, orders: outbox.orders, earlierCash: register.actions,
    variantGone,
  });
  saleOrder.current = sale.order;
  usePublishLiveSale(liveSale, sale);
  // The store name only: a display never shows the cashier or the register (Front desk ruling 4, 2026-11-18).
  useSaleDisplay(customerDisplay, { order: sale.order, stage: sale.stage }, { receipt: { storeName: storeLabel(session), paymentMethods: tenderMethods }, methodTitle, declinedMessage: t('vendurepos.till_screen.payment_declined') });
  useDefaultCustomer(sale, session);
  const taxZone = useTaxZone(session);
  const prefill = useSaleAddressPrefill(sale, session, taxZone, capabilities?.orderCreate);
  // A store that taxes by address would refuse this sale after payment: no tender until the address is removed.
  const saleAddr = liveSaleAddresses(sale.order);
  const addressBlock = addressBlocked(taxZone, capabilities?.orderCreate, saleAddr.billing, saleAddr.shipping);
  const feeBlock = feeCouponBlock(sale.order, t);
  const [parkedOpen, setParkedOpen] = useState(false);
  const [parked, setParked] = useState<ParkedOrderSummary[]>([]);
  useEffect(() => {
    if (!drafts) { setParked([]); return; }
    const subscription = parkedOrderSummaries$(drafts).subscribe(setParked);
    return () => subscription.unsubscribe();
  }, [drafts]);
  // ADR 0014 §5: show the current cashier's parked sales and unstamped ones (the device name's and unstamped ones when no cashier is chosen).
  // A device-key till without the cashier layer shows all parked sales, as before M7.
  const { mine, others } = useMemo(() => parkedLists(parked, identity, parkedByCashier, canTakeOver), [parked, identity, parkedByCashier, canTakeOver]);
  const [othersOpen, setOthersOpen] = useState(false);
  const { discard, discardWithApproval, discardCash } = useParkedSales(drafts ?? undefined, outbox.orders ? {
    cash: { earlierCash: register.actions, orders: outbox.orders, currency: session.settings.currency },
  } : undefined);
  const [discardTarget, setDiscardTarget] = useState<{ triple: ParkedTriple; sessionId: string; cash?: ParkedCashAnswer } | null>(null);
  const paidMinor = capturedMinor(sale.order.payments);
  useEffect(() => onHolds({ parkedSales: mine.length, paidMinor: paidOnOpenSales(paidMinor, mine) }), [mine, paidMinor, onHolds]);
  // A refused switch (unresolved partial payment, payment in motion, tender) says why under the strip, like ParkedSales' resume.
  const [switchError, setSwitchRefusal] = useSaleRefusalLine();
  const [openSaleError, setOpenSaleRefusal] = useOpenSaleRefusalLine();
  const switchTo = useCallback(async (id: string | null) => {
    const refusal = await sale.switchSale(id);
    setSwitchRefusal(refusal || null);
    if (!refusal) setOpenSaleRefusal(null);
  }, [sale, setSwitchRefusal, setOpenSaleRefusal]);
  // Whatever sale is now on screen, a line about another sale waiting in Parked no longer applies (#593 re-review S1).
  useEffect(() => setOpenSaleRefusal(null), [sale.order.id, setOpenSaleRefusal]);
  useEffect(() => {
    if (openSaleId === null) return;
    onOpenSale();
    if (parkedByAnother(parked, mine, openSaleId)) {
      setOpenSaleRefusal(OPEN_SALE_PARKED_BY_ANOTHER);
      return;
    }
    void sale.switchSale(openSaleId).then(refusal => {
      setOpenSaleRefusal(refusal || null);
      if (!refusal) setSwitchRefusal(null);
    });
  }, [openSaleId, onOpenSale, parked, mine, sale, setOpenSaleRefusal, setSwitchRefusal]);
  const [openOrdersPosition, setOpenOrdersPosition] = useState(() => loadOpenOrdersPosition());
  const switchLocked = useSwitchLock(sale.switching);
  useEffect(() => onSaving(sale.saving || switchLocked), [sale.saving, switchLocked, onSaving]);
  useReportHeldPayment(sale, onHeldPayment);
  const wide = useWindowDimensions().width >= WIDE_MIN_WIDTH;
  const { stage } = sale;
  // Before the tender the cart follows the binding: a pin whose tender never started (startTender returns silently on a
  // locked sale, an empty cart or unpriced coupons) is dropped, so a later rebind is never stamped with the old drawer.
  useEffect(() => { if (stage.kind === 'cart' && tenderDrawer !== null) setTenderDrawer(null); }, [stage.kind, tenderDrawer]);
  // TallyUI's one tender reducer, read by the scanner too; its `picker` puts the per-unit steppers in the locked cart.
  const tender = useTender(sale, tenderMethods);
  useCardReaderConnection(drivers, session);
  const currency = session.settings.currency;
  const configuredFloatMinor = loadOpeningFloatMinor(boundRegisterId);
  // H4: this till can complete a fully paid sale and show any change above the receipt.
  const completeWhenPaid = loadCompleteWhenPaid();
  const countSession = register.session;
  // The register refuses to count or close under a tender.
  useEffect(() => {
    onTender(stage.kind === 'tender');
    return () => onTender(false);
  }, [stage.kind, onTender]);
  useEffect(() => {
    onReceipt(stage.kind === 'receipt');
    return () => onReceipt(false);
  }, [stage.kind, onReceipt]);
  const [payError, setPayError] = useState<string>();
  async function checkout() {
    await beginCheckout({ settle: prefill.settle, blocked: addressBlock ? addressZoneBlockText(t) : feeBlock, setError: setPayError,
      start: () => startTenderInSession(register, sale, 'cash', t, (id) => setTenderDrawer((current) => current ?? id)) });
  }
  const format = useCurrencyFormatter();
  // Narrow only. The cashier picks the tab. An add or a scan never switches it unless the scan closes a panel.
  // After a restart, only a sale restored with a notice opens the Cart tab (#1114).
  // An unpaid cart comes back without a notice. Starting checkout also
  // selects Cart because checkout is drawn in the cart column and the phone's tab bar is hidden during checkout.
  // The Cart tab shows whatever stage the sale is at. On a wide layout, restoring a sale with a notice
  // sets the tab unseen, so a later narrowing shows the Cart.
  const [tab, setTab] = useState<'products' | 'cart'>('products');
  const restoredAt = sale.restored?.at;
  useEffect(() => { if (restoredAt) setTab('cart'); }, [restoredAt]);
  useEffect(() => { if (stage.kind === 'tender') setTab('cart'); }, [stage.kind]);
  // The Cart tab, or the SKU of the cart line an add just landed on.
  const [highlight, setHighlight] = useState<'tab' | { sku: string | undefined } | null>(null);
  // A scanned code no product has, or a scan while this sale is being paid or the register closed: shown on either tab
  // until the next add (a payment's notice also until the tender ends, a closing one until the register is done).
  const [scanNotice, setScanNotice] = useState<{ notFound: string } | 'finish-sale' | 'finish-closing' | null>(null);
  useEffect(() => { if (stage.kind !== 'tender') setScanNotice((notice) => notice === 'finish-sale' ? null : notice); }, [stage.kind]);
  useEffect(() => { if (!registerClosing) setScanNotice((notice) => notice === 'finish-closing' ? null : notice); }, [registerClosing]);
  const highlightTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(highlightTimer.current), []);
  const onProducts = !wide && tab === 'products';
  // v2's "<name> added to cart" toast, for an add the sale took (never a refused one).
  const toast = useAddToast();
  // Auto-show receipt off (CHECKLIST 9.10): a finished sale goes straight to the next one, confirmed by a toast. The
  // receipt still mounts for one commit, so SaleReceipt's auto-print (a child's effect, run before this one) prints it
  // first: its print job holds its own receipt, so one commit is enough.
  // A card-reader sale goes on only after store confirmation and auto-print; if the store did not take it, the receipt stays.
  const saleDone = useAddToast();
  // A direct print that fails once its receipt has gone (Auto-show off, or New sale before the printer answered) shows
  // here, until the next add or PRINT_FAILED_TOAST_MS. While the receipt shows, its own status line says it.
  const printFailedToast = useAddToast(PRINT_FAILED_TOAST_MS);
  function onPrintFailedAfterClose(text: string) {
    // It says the sale is done too, and two toasts would sit on top of each other.
    saleDone.hide();
    printFailedToast.show(text);
  }
  const skippedReceipt = useRef<string | null>(null);
  const [confirmedReceipt, setConfirmedReceipt] = useState<string | null>(null);
  useEffect(() => {
    if (stage.kind !== 'receipt' || !receiptSkipDue(stage.order, stage.order.id, loadAutoShowReceipt(), skippedReceipt.current, confirmedReceipt,
      loadCompleteWhenPaid() && receiptChangeMinor(stage.order, stage.posOrder) > 0)) return;
    skippedReceipt.current = stage.order.id;
    saleDone.show(stage.order.id);
    sale.newSale();
  }, [stage, sale, saleDone, confirmedReceipt]);
  function add(entry: Parameters<typeof sale.add>[0], showLine = !onProducts, scanned = false) {
    // Only the cart takes new lines: a tender or a receipt is for the sale as it stands (a scan has just left them).
    if (stage.kind !== 'cart' && !scanned) return;
    const added = sale.add(entry, connector.traits.product);
    if (typeof added === 'object' && added.lineId) {
      printFailedToast.hide();
      toast.show(added.lineId);
    }
    setScanNotice(null);
    // Confirmed in place: on Products the Cart tab's count and total tick up and the tab lights up briefly; where the
    // cart shows, the line lights up.
    setHighlight(showLine ? { sku: entry.variant.sku } : 'tab');
    clearTimeout(highlightTimer.current);
    highlightTimer.current = setTimeout(() => setHighlight(null), CART_HIGHLIGHT_MS);
  }
  const highlightSku = typeof highlight === 'object' ? highlight?.sku : undefined;
  // v2's Split (CHECKLIST 3.1) offers even splits or a percent of the rest in TenderPane and pay-by-item steppers in the locked cart.
  const tenderPane = (
    <ScrollView>
      <WaitingCardNotice orders={outbox.orders} sale={sale.order} />
      <ReaderUnknownNotice order={sale.order} drivers={drivers} t={t} />
      <TenderPane sale={sale} state={tender.state} dispatch={tender.dispatch} methods={tenderMethods} drivers={drivers} percentSplit completeOnPaid={completeWhenPaid} offline={offline} settlesLater={settlesLater} onOpenReaderSettings={onCardReaderSettings} />
    </ScrollView>
  );
  const lockedCart = (
    <SaleCart locked sale={sale} taxClasses={taxClasses} canEditPrice={loadPriceEditAllowed()} onCheckout={() => void checkout()} payError={payError}
      shippingMethods={shippingMethods}
      highlightSku={highlightSku} picker={tender.picker} />
  );
  // v2 cart/tabs.tsx: every open sale is a tab at the foot (or, by Settings, the top) of the cart; switching parks the current one (CHECKLIST 2.1, 9.10).
  const openSaleTabs = drafts ? (
    <>
      {switchError ? <Text testID="open-sale-tabs-error" className="px-4 py-2 text-sm text-destructive">{switchError}</Text> : null}
      <OpenSaleTabs sales={openSales(sale.order, mine)} currency={session.settings.currency}
        className={openOrdersPosition === 'top' ? 'border-t-0 border-b' : undefined}
        onSelect={(id) => void switchTo(id)} onNew={() => void switchTo(null)} />
    </>
  ) : null;
  const cart = (payGate?: ReactNode) => (
    <>
      {openOrdersPosition === 'top' ? openSaleTabs : null}
      {drafts ? (<>
        <Button testID="parked-open" variant="secondary" onPress={() => setParkedOpen(true)}>
          <Text>{mine.length > 0 ? t('vendurepos.till_screen.parked', { number: mine.length }) : t('vendurepos.till_screen.park')}</Text>
        </Button>
        {others.length > 0 ? <Button testID="parked-others-open" variant="secondary" onPress={() => setOthersOpen(true)}>
          <Text>{t('vendurepos.parked_takeover.open', { number: others.length })}</Text>
        </Button> : null}
      </>) : null}
      <SaleCustomer sale={sale} connector={connector} session={session} onSettings={() => onSettingsCard('cart')} orderCreate={capabilities?.orderCreate} taxZone={taxZone} />
      {/* Narrow, on the Products tab, the cart is mounted but hidden: its chords stay off, so none acts on a sale out of sight. */}
      <SaleCart sale={sale} taxClasses={taxClasses} canEditPrice={loadPriceEditAllowed()} onCheckout={() => void checkout()}
        payGate={payGate ?? (addressBlock ? <AddressZoneGate sale={sale} /> : feeBlock !== null ? <FeeCouponGate text={feeBlock} /> : undefined)} payError={payError}
        shippingMethods={shippingMethods}
        shortcuts={!onProducts}
        onOpenParked={drafts ? () => setParkedOpen(true) : undefined}
        highlightSku={highlightSku} store={receiptStore} />
      {openOrdersPosition === 'bottom' ? openSaleTabs : null}
    </>
  );
  // A scan outside a text field, on either tab: the catalogue search's own barcode-then-SKU lookup over the same
  // stock-overlaid entries. A scan into the search field is the field's alone (the listener leaves inputs be): one add.
  const scannable = useStockOverlaid(products) as typeof products;
  // A scan is intent to sell (Front desk, 2026-09-30; docs/scan-policy.md): it closes the Orders or Register panel (and a
  // cash-movement sheet), and an add shows its line on the Cart tab. The register counting or closing adds nothing and
  // says so. From the receipt it starts the next sale (New sale), and from a tender with no payment it goes back to the
  // cart (Back to the cart), then adds. A payment taken, cash typed on the keypad (a cleared entry does not count), or
  // saving is this sale being finished: the scan changes nothing and says so. An unknown code only says so, whatever the stage.
  /** A scanned code, from the wedge, camera or directly connected scanner: docs/scan-policy.md. Returns true only when it added. */
  function onScan(code: string): true | void {
    const entry = findEntryByCode(catalogueEntries(scannable, connector.traits.product), code);
    const paying = stage.kind === 'tender' && (sale.saving || sale.order.payments.length > 0 || tenderTyped(tender.state));
    if (panelOpen) onClosePanels();
    if (!entry) return setScanNotice({ notFound: code });
    if (registerClosing) return setScanNotice('finish-closing');
    if (paying) return setScanNotice('finish-sale');
    if (stage.kind === 'receipt') sale.newSale();
    if (stage.kind === 'tender') sale.cancelTender();
    if (panelOpen) setTab('cart');
    add(entry, panelOpen || !onProducts, true);
    return true;
  }
  // The wedge listens only while the till is focused and Settings does not cover it, so a scan in Settings adds nothing
  // to a sale nobody can see. The settings chosen there apply when the till comes back into focus (the /settings route)
  // or the Settings panel closes.
  const [cartSide, setCartSide] = useState(() => loadCartSide());
  const [focused, setFocused] = useState(true);
  const rereadSettings = useCallback(() => {
    setCartSide(loadCartSide());
    setOpenOrdersPosition(loadOpenOrdersPosition());
  }, []);
  useFocusEffect(useCallback(() => {
    setFocused(true);
    rereadSettings();
    return () => setFocused(false);
  }, [rereadSettings]));
  useEffect(() => { if (!settingsOpen) rereadSettings(); }, [rereadSettings, settingsOpen]);
  const [scanDedupe] = useState(() => createScanDedupe());
  useWedgeScanner((code) => scanDedupe.run(code, 'wedge', onScan), focused && !settingsOpen);
  useDeviceScans((code, kind) => scanDedupe.run(code, kind, onScan), focused && !settingsOpen);
  const camera = useCameraScanner(onScan);
  const cameraPermission = useNativeCameraPermission();
  const catalogueHidden = (!wide && tab === 'cart') || (wide && stage.kind === 'tender');
  const showCount = products.length > 0 && shownCount !== null;
  const [cameraHeight] = useState(() => loadCameraPanelHeight());
  const notice = scanNotice === 'finish-sale' ? (
    <Text testID="scan-finish-sale" className="text-sm text-muted-foreground">{t('vendurepos.till_screen.scan_finish_sale')}</Text>
  ) : scanNotice === 'finish-closing' ? (
    <Text testID="scan-finish-closing" className="text-sm text-muted-foreground">{t('vendurepos.till_screen.scan_finish_closing')}</Text>
  ) : scanNotice ? (
    // The catalogue search's own wording for a code with no product.
    <Text testID="scan-not-found" className="text-sm text-muted-foreground">{t('vendurepos.till_screen.scan_not_found', { code: scanNotice.notFound })}</Text>
  ) : null;
  // v2's sale-screen shortcuts (AUDIT §21): only while the till is on screen; TallyUI's dialogs and TenderPane silence them.
  return (
    <ShortcutProvider enabled={focused && !settingsOpen && !panelOpen && !registerClosing}>
      {notice && overSheet ? (
        // Drawn after the Z sheet, so above it, and below its unsynced note: a scan is never silent.
        <Portal name="scan-notice">
          <View className="fixed left-1/2 top-20 z-50 -translate-x-1/2 rounded-md border border-border bg-background px-4 py-2">{notice}</View>
        </Portal>
      ) : notice ? <View dataSet={{ print: 'hide' }} className="border-b border-border px-4 py-2">{notice}</View> : null}
    <View className={wide ? (cartSide === 'left' ? 'flex-1 flex-row-reverse' : 'flex-1 flex-row') : 'flex-1'}>
      {/* The tab not shown is hidden, never unmounted: the catalogue keeps its search and the cart its stage. */}
      <View testID="till-catalogue" dataSet={{ print: 'hide' }} className="flex-1" style={catalogueHidden ? { display: 'none' } : undefined}>
        {/* A failed first pull is not loading despite having no sync timestamp. */}
        {/* The v2 till shows category navigation and the grid/table toggle by default (WCPOS monorepo `next`, `contexts/ui-settings/initial-settings.json`). Browse by and Variations come from Settings › General › Products (catalogueView): v2's tiles and v2's "Open in place" by default. */}
        <Catalogue
          {...catalogueView}
          {...catalogueFilters}
          footer={catalogueView.categoryBrowse === 'tiles' ? catalogueFoot : null}
          cameraScan={cameraScanShown(Platform.OS, nativeCamera)}
          // The panel unmounts while the catalogue is hidden, so the camera is let go.
          cameraScanner={catalogueHidden ? undefined : { ...camera, height: cameraHeight, onHeightChange: (height) => saveCameraPanelHeight(height),
            viewfinder: nativeCamera?.Viewfinder, permission: cameraPermission }}
          showCategoryNav
          showViewToggle
          columns={productColumns}
          // v2's filter row: the In Stock pill, on by default (TallyUI's default filters), then one pill per public facet
          // as v2's Tag and Brand pills (1.6c), each carrying v2's glyph; On sale and Featured do not apply to Vendure (CHECKLIST 1.6).
          showFilterBar
          filterChips={IN_STOCK_PILL}
          termPills={facetPills.termPills}
          filterChipIcon={filterChipIcon}
          filterGroupIcon={filterGroupIcon}
          loading={!lastSyncedAt && !error}
          products={products}
          searchText={catalogue.searchText}
          searchDebounceMs={SEARCH_DEBOUNCE_MS}
          onResultsChange={setShownCount}
          // Show each collection's featured image (1.5b) and leave private collections out once the read lands (1.5c).
          categories={categories}
          traits={facetPills.traits}
          currency={session.settings.currency}
          lastSyncedAt={lastSyncedAt}
          lastStockCheckAt={stockOverlayAsOf ? new Date(stockOverlayAsOf) : null}
          onSelect={add}
          cartLines={sale.order.lineItems}
          statusText={error ?? (lastSyncedAt ? undefined : t('vendurepos.till_screen.syncing_catalogue'))}
          searchAccessory={<IconButton testID="product-settings-open" variant="ghost" size="sm" accessibilityLabel={t('vendurepos.till_screen.product_settings')} onPress={() => onSettingsCard('products')}><SlidersIcon size={18} /></IconButton>}
        />
        {/* v2's grid foot (CHECKLIST 1.8) under Browse by Chips: TallyUI's Catalogue draws v2's tally itself only when it browses by tiles, so the app draws the count only otherwise (#1204). n comes from Catalogue's onResultsChange and N is the size of the local catalogue. */}
        {catalogueView.categoryBrowse !== 'tiles' && (showCount || catalogueFoot) && (
          <View testID="catalogue-foot" className="flex-row items-center justify-end border-t border-border px-3 py-1.5">
            {catalogueFoot ? <View className="min-w-0 flex-1">{catalogueFoot}</View> : null}
            {showCount && (
              <Text testID="catalogue-count" className="text-xs text-muted-foreground">{t('vendurepos.till_screen.showing', { shown: shownCount, total: products.length })}</Text>
            )}
          </View>
        )}
      </View>
      {wide && stage.kind === 'tender' ? (
        <View dataSet={{ print: 'hide' }} className="flex-1">
          {tenderPane}
        </View>
      ) : null}
      <View testID="till-cart" dataSet={sale.stage.kind === 'receipt' ? undefined : { print: 'hide' }} className={wide ? (cartSide === 'left' ? 'w-96 border-r border-border' : 'w-96 border-l border-border') : 'flex-1'} style={onProducts ? { display: 'none' } : undefined}>
        {cartHead}
        {openSaleError ? (
          <View dataSet={{ print: 'hide' }}>
            <Text testID="open-sale-error" className="px-4 py-2 text-sm text-destructive">{openSaleError}</Text>
          </View>
        ) : null}
        {/* A narrow tender shows the pane alone, but for pay-by-item: then the locked cart, steppers and all, sits above it.
            The pane keeps its place in the tree, since a remount records the tender afresh and so closes the Split. */}
        {stage.kind === 'tender' ? (wide ? lockedCart : (
          <View className="flex-1">
            {tender.picker ? lockedCart : null}
            <View className={tender.picker ? 'flex-1 border-t border-border' : 'flex-1'}>{tenderPane}</View>
          </View>
        )) : stage.kind === 'receipt' ? (
          <ScrollView>
            <SaleReceipt sale={sale} paymentMethods={tenderMethods} store={receiptStore} cashier={identity} till={session.kind === 'api-key' && identity === tillIdentity(session)} registerId={saleRegisterId}
              changeHeadline={completeWhenPaid}
              onConfirmed={setConfirmedReceipt} onPrintFailedAfterClose={onPrintFailedAfterClose} orders={outbox.orders} capabilities={capabilities} context={receiptContext} />
          </ScrollView>
        ) : register.session?.status === 'conflict' ? cart(
          <RegisterConflictCard register={register} registerContract={capabilities?.register} onChoseAnother={onRebindRegister} className="mt-2 border border-border" />
        ) : register.session ? (
          // Counting (or finishing a close) swaps the cart for the count; one drawer per till, so no picker.
          <RegisterColumn register={register} registerId={boundRegisterId} registers={[]} onPick={() => undefined} currency={currency}
            configuredFloatMinor={configuredFloatMinor ?? null}
            countSlot={
              <CountSlot register={register} currency={currency} approve={approvalSheet.approve} approving={approvalSheet.approving} onOpenOrder={onOpenOrder}
                lines={register.session?.status === 'counting' ? closeWarningLines(parked.length, paidOnOpenSales(paidMinor, parked), refunds, register.session.id) : null}
                onPrint={onCloseAndPrint && countSession ? () => onCloseAndPrint(countSession.id) : undefined}
                registerName={countRegisterName}
                description={countDescription(storeLabel(session), register.session?.opened_at_gmt, identity, new Date(), t, locale)} />
            } cartEmpty={!sale.order.lineItems.length}>
            {cart()}
          </RegisterColumn>
        // #585: while the session loads after sign-in, register.session is still null; the card would flash for a till whose drawer is open.
        ) : cart(registerReady && !register.loading
          // The cart stays usable with no session; only Checkout waits for the register to open (INTEGRATION.md).
          ? <>
            {storeApprovesCloses(capabilities) ? <RefusedCloseCard register={register} reapprove={approvalSheet.reapprove}
              className="mt-2 border border-border rounded-md bg-card p-3" /> : null}
            <OpenRegisterCard key={boundRegisterId} register={register} currency={currency} configuredFloatMinor={configuredFloatMinor ?? null} className="mt-2 border border-border" />
          </>
          : <Text className="mt-2 text-sm text-muted-foreground">{t('vendurepos.till_screen.opening_register')}</Text>)}
      </View>
      {wide || stage.kind === 'tender' ? null : (
        <PhoneTabBar tab={tab} onTab={setTab} count={stage.kind === 'receipt' ? 0 : cartItemCount(sale.order)}
          cartName={stage.kind === 'receipt' ? t('vendurepos.till_screen.tab_cart') : cartTabLabel(sale.order, format, t)}
          lit={highlight === 'tab'} t={t} />
      )}
      {approvalSheet.dialog}
      <ParkedSales sale={sale} parked={mine} discardCash={outbox.orders ? discardCash : undefined}
        // U11: a draft holding a payment taken at the till, with or without a session, or an entered payment needs a manager's approval recorded
        // at the store (the sheet below); its legs stay in the tenders of the sessions that took them. A captured payment marked reopened, or
        // no open session, is refused.
        onDiscard={async (id, cash) => {
          const step = await discardParkedSale(drafts!, id, t, {
            sessionId: register.session?.status === 'open' || register.session?.status === 'counting' ? register.session.id : null,
            storeApproval: usesStoreApproval(capabilities, register.liveAtStore),
          }, discard);
          if (step.kind === 'approve') { setDiscardTarget({ triple: step.triple, sessionId: register.session!.id, cash }); setParkedOpen(false); }
        }}
        currency={session.settings.currency} open={parkedOpen} onOpenChange={setParkedOpen} />
      {drafts ? <OtherParkedSheet session={session} drafts={drafts} others={others} cashierRef={identity} currency={session.settings.currency}
        open={othersOpen} onOpenChange={setOthersOpen} onTakenOver={() => { setOthersOpen(false); setParkedOpen(true); }} /> : null}
      {drafts ? <ParkedDiscardSheet session={session} drafts={drafts} target={discardTarget} cashierRef={identity} discardWithApproval={discardWithApproval}
        currency={session.settings.currency}
        onClose={() => setDiscardTarget(null)} onDiscarded={() => { setDiscardTarget(null); setParkedOpen(true); }} /> : null}
      {/* A line removed meanwhile shows nothing. */}
      <AddToast name={sale.order.lineItems.find((line) => line.id === toast.lineId)?.name ?? null} />
      <AddToast name={saleDone.lineId} title={t('vendurepos.till_screen.sale_complete')} testID="sale-complete-toast" />
      <AddToast name={printFailedToast.lineId} title={printFailedToast.lineId ?? ''} testID="print-failed-toast"
        variant="destructive" />
      {/* TallyUI #1895: the pay-back of a discarded paid sale; terminal refunds stay until closed. */}
      <PaidBackToast paidBack={sale.paidBack} />
      {/* v2's Alt+/ sheet (AUDIT §21): every chord with its label, greyed while it cannot act; a row runs its chord. */}
      <ShortcutHelpSheet />
    </View>
    </ShortcutProvider>
  );
}
