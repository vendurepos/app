// The till frame's nav glyphs, drawn as Tally Woo's `apps/pos/components/app-rail.tsx` ports v2's tabler set (WCPOS
// monorepo `packages/components/src/icon/components/tabler/`, MIT): POS is Woo's `RegisterIcon`, Orders its
// `ReceiptIcon`, Settings its `GearIcon` (tabler `settings`); the cash register session is tabler `cash`.
// The third argument names the TallyUI glyph that Settings › Theme › Icons redraws the icon with.
import { Line, Path, Rect } from 'react-native-svg';
import { createSvgIcon } from '@tallyui/components';

export const PosIcon = createSvgIcon('PosIcon', () => (
  <><Rect x={3} y={9} width={18} height={12} rx={2} /><Line x1={7} y1={4} x2={17} y2={4} /><Line x1={12} y1={4} x2={12} y2={9} /><Line x1={7} y1={15} x2={17} y2={15} /></>
), 'register');

// Products: tabler's `gift` outline (v2's Products door).
export const ProductsIcon = createSvgIcon('ProductsIcon', () => (
  <>
    <Path d="M3 9a1 1 0 0 1 1 -1h16a1 1 0 0 1 1 1v2a1 1 0 0 1 -1 1h-16a1 1 0 0 1 -1 -1z" />
    <Path d="M12 8v13" />
    <Path d="M19 12v7a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2v-7" />
    <Path d="M7.5 8a2.5 2.5 0 0 1 0 -5a4.8 8 0 0 1 4.5 5a4.8 8 0 0 1 4.5 -5a2.5 2.5 0 0 1 0 5" />
  </>
), 'gift');

export const OrdersIcon = createSvgIcon('OrdersIcon', () => (
  <><Path d="M6 2h12v20l-3-2-3 2-3-2-3 2z" /><Line x1={9} y1={7} x2={15} y2={7} /><Line x1={9} y1={11} x2={15} y2={11} /><Line x1={9} y1={15} x2={13} y2={15} /></>
), 'receipt');

// Customers: tabler's `users` outline (v2's Customers door).
export const CustomersIcon = createSvgIcon('CustomersIcon', () => (
  <>
    <Path d="M5 7a4 4 0 1 0 8 0a4 4 0 1 0 -8 0" />
    <Path d="M3 21v-2a4 4 0 0 1 4 -4h4a4 4 0 0 1 4 4v2" />
    <Path d="M16 3.13a4 4 0 0 1 0 7.75" />
    <Path d="M21 21v-2a4 4 0 0 0 -3 -3.85" />
  </>
), 'customers');

// Reports: tabler's `chart-bar` outline.
export const ReportsIcon = createSvgIcon('ReportsIcon', () => (
  <Path d="M3 12m0 1a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z M10 8m0 1a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-2a1 1 0 0 1-1-1z M17 4m0 1a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v15a1 1 0 0 1-1 1h-2a1 1 0 0 1-1-1z M4 21h16" />
), 'reports');

export const CashIcon = createSvgIcon('CashIcon', () => (
  <>
    <Path d="M7 11a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2z" />
    <Path d="M12 14a2 2 0 1 0 4 0a2 2 0 1 0-4 0" />
    <Path d="M17 9V7a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2" />
  </>
), 'cash');

// Store health: tabler's `activity` outline (v2's Store health door).
export const HealthIcon = createSvgIcon('HealthIcon', () => <Path d="M3 12h4l3 8l4 -16l3 8h4" />, 'health');

// Notifications: tabler's `bell` outline (v2's Notifications door).
// TallyUI 6.7.0's ICON_NAMES has no bell, sliders or refresh, so these three keep their drawings under every icon set.
export const BellIcon = createSvgIcon('BellIcon', () => (
  <><Path d="M10 5a2 2 0 1 1 4 0a7 7 0 0 1 4 6v3a4 4 0 0 0 2 3h-16a4 4 0 0 0 2 -3v-3a7 7 0 0 1 4 -6" /><Path d="M9 17v1a3 3 0 0 0 6 0v-1" /></>
));

export const SettingsIcon = createSvgIcon('SettingsIcon', () => (
  <>
    <Path d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 0 0 2.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 0 0 1.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 0 0-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 0 0-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 0 0-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 0 0-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 0 0 1.066-2.573c-.94-1.543.826-3.31 2.37-2.37 1 .608 2.296.07 2.572-1.065" />
    <Path d="M9 12a3 3 0 1 0 6 0 3 3 0 0 0-6 0" />
  </>
), 'settings');

// Support: an outline speech bubble holding tabler `help`'s question mark.
export const SupportIcon = createSvgIcon('SupportIcon', () => (
  <>
    <Path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-6l-5 3v-3H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" />
    <Path d="M12 12a2 2 0 0 0 .914-3.782a1.98 1.98 0 0 0-2.414.483" />
    <Path d="M12 15v.01" />
  </>
), 'support');

// Sliders: tabler's `adjustments-horizontal` (v2's cart and product settings button, 04h and 02f).
export const SlidersIcon = createSvgIcon('SlidersIcon', () => (
  <>
    <Path d="M12 6a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" />
    <Path d="M4 6l8 0" /><Path d="M16 6l4 0" />
    <Path d="M6 12a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" />
    <Path d="M4 12l2 0" /><Path d="M10 12l10 0" />
    <Path d="M15 18a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" />
    <Path d="M4 18l11 0" /><Path d="M19 18l1 0" />
  </>
));

// Refresh: tabler's `refresh` (v2's ↻ after the Orders count, 07b).
export const RefreshIcon = createSvgIcon('RefreshIcon', () => (
  <>
    <Path d="M20 11a8.1 8.1 0 0 0 -15.5 -2m-.5 -4v4h4" />
    <Path d="M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4" />
  </>
));

// Facet pills: tabler's `folder` (v2's Category, Tag and Brand pills, 02d); icon sets redraw it as their category glyph.
export const FolderIcon = createSvgIcon('FolderIcon', () => (
  <Path d="M5 4h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-11a2 2 0 0 1 2 -2" />
), 'category');

// In Stock pill: tabler's `building-store` (v2's In Stock pill, 02d). ICON_NAMES has no shop, so every icon set keeps this drawing.
export const StoreIcon = createSvgIcon('StoreIcon', () => (
  <>
    <Path d="M3 21l18 0" />
    <Path d="M3 7v1a3 3 0 0 0 6 0v-1m0 1a3 3 0 0 0 6 0v-1m0 1a3 3 0 0 0 6 0v-1h-18l2 -4h14l2 4" />
    <Path d="M5 21l0 -10.15" />
    <Path d="M19 21l0 -10.15" />
    <Path d="M9 21v-4a2 2 0 0 1 2 -2h2a2 2 0 0 1 2 2v4" />
  </>
));

// Tabler's `circle-percentage` outline is v2's coupon chip glyph.
export const DiscountIcon = createSvgIcon('DiscountIcon', () => (
  <>
    <Path d="M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0 -18 0" />
    <Path d="M9 15.075l6 -6.075" />
    <Path d="M9 9.105v.015" />
    <Path d="M15 15.12v.015" />
  </>
));
