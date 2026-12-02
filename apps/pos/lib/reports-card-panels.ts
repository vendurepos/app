import type { SalesCardId, SalesPanelId } from '@tallyui/components';
import type { SalesFigures } from '@tallyui/pos';

/** The card's TallyUI panel, or null for Orders (still opens the Orders screen) and Refunds (no panel in 6.7.0). */
export function cardPanel(card: SalesCardId): SalesPanelId | null {
  switch (card) {
    case 'payments':
    case 'products':
    case 'categories':
    case 'taxes':
    case 'where-sold':
    case 'brands':
    case 'cashiers':
      return card;
    // Stand-in: remove when TallyUI/tallyui#1215 ships Orders/Refunds panels or a per-card open control.
    case 'orders':
    case 'refunds':
      return null;
  }
}

/** The panel's scope line: the period as Print summary words it ("2026-11-17" or "2026-11-17 – 2026-11-18"), then " · <tillOnly>" when the figures are this till's own. */
export function panelScope(figures: SalesFigures, tillOnly: string | null): string {
  const { from, to } = figures.range;
  const period = from === to ? from : `${from} – ${to}`;
  return tillOnly ? `${period} · ${tillOnly}` : period;
}

// TallyUI's CSV_NAMES in @tallyui/components reports/card-panel.tsx uses the card id except for Where sold.
const csvNames: Partial<Record<SalesPanelId, string>> = { 'where-sold': 'channels' };

/** TallyUI's file name, unchanged for the store's figures; for this till's own, e.g. "sales-channels-this-till-<from>-<to>.csv" (8.1n's marker). */
export function panelCsvFileName(card: SalesPanelId, filename: string, tillOnly: string | null): string {
  const prefix = `sales-${csvNames[card] ?? card}-`;
  if (tillOnly === null || !filename.startsWith(prefix)) return filename;
  return `${prefix}this-till-${filename.slice(prefix.length)}`;
}
