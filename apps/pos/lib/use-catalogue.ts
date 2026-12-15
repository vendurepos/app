import { useEffect, useMemo, useState } from 'react';
import { withStockOverlay, type TallyConnector } from '@tallyui/core';
import { stockOverlay$, stockOverlayAsOf$ } from '@tallyui/pos';
import type { RxCollection } from 'rxdb';
import type { Subscription } from 'rxjs';
import { catalogueConnector, removeCatalogueDatabaseWithin, startCatalogueSync, stopCatalogueSync } from './catalogue';
import { sessionKey, type Session } from './session';
import { sessionMoneyPrecision } from './store-money';
import { searchFieldsText, useSearchFields } from './search-fields';
import { catalogueStatus, INITIAL_CATALOGUE_STATUS, type CatalogueError, type CatalogueEvent, type CatalogueRefusal } from './catalogue-status';
import { catalogueNoticeText } from './catalogue-notice';
import { useAppT } from './use-app-t';

// One connector per store session (TallyUI #307): a shared instance would share its reconcile feeds across stores.
// The session key, not the session object, decides when it is rebuilt.
export function useCatalogueConnector(session: Session): TallyConnector;
export function useCatalogueConnector(session: Session | null): TallyConnector | null;
export function useCatalogueConnector(session: Session | null): TallyConnector | null {
  const key = session ? sessionKey(session) : null;
  const searchFields = useSearchFields(session);
  const precision = session ? sessionMoneyPrecision(session) : null;
  return useMemo(() => session ? catalogueConnector(session, searchFields) : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, searchFields, precision]);
}

export function useCatalogue(session: Session, hold = false): {
  connector: TallyConnector;
  products: any[];
  searchText: ReturnType<typeof searchFieldsText>;
  productsCollection: RxCollection | null;
  /** The whole catalogue as read once the sync now running has synced (null until then, and again whenever it restarts); only that read writes it, never the live list. */
  loadedProducts: readonly any[] | null;
  lastSyncedAt: Date | null;
  error: string | null;
  refusal: CatalogueRefusal | null;
  stockOverlay: ReadonlyMap<string, unknown> | undefined;
  stockOverlayAsOf: string | undefined;
  redownloading: boolean;
  redownload(): Promise<'removed' | 'timed_out' | 'failed'>;
} {
  const t = useAppT();
  const connector = useCatalogueConnector(session);
  const searchFields = useSearchFields(session);
  const searchText = useMemo(() => searchFieldsText(searchFields), [searchFields]);
  const [products, setProducts] = useState<any[]>([]);
  const [lastSyncedAt, setLastSyncedAt] = useState<Date | null>(null);
  const [error, setError] = useState<CatalogueError | null>(null);
  const [stockOverlay, setStockOverlay] = useState<Map<string, unknown>>();
  const [stockOverlayAsOf, setStockOverlayAsOf] = useState<string>();
  // Bumping the generation restarts the sync (Clear & re-download).
  const [generation, setGeneration] = useState(0);
  const [redownloading, setRedownloading] = useState(false);
  const [productsCollection, setProductsCollection] = useState<RxCollection | null>(null);
  const [loadedProducts, setLoadedProducts] = useState<readonly any[] | null>(null);
  const overlaidProducts = useMemo(() => products.map(doc => withStockOverlay(doc, connector.reconcile?.stock, stockOverlay)), [products, connector, stockOverlay]);

  useEffect(() => {
    if (hold) return;
    setError(null);
    setLoadedProducts(null);
    let cancelled = false;
    let collection: RxCollection | null = null;
    let reads = 0;
    const subscriptions: Subscription[] = [];
    let catalogueState = INITIAL_CATALOGUE_STATUS;
    function feed(event: CatalogueEvent) {
      if (cancelled) return;
      const step = catalogueStatus(catalogueState, event);
      catalogueState = step.state;
      if (step.synced) {
        setLastSyncedAt(new Date());
        const read = ++reads;
        void collection?.find().exec().then((docs) => {
          if (!cancelled && read === reads) setLoadedProducts(docs.map((doc) => doc.toJSON()));
        }).catch((error) => console.warn('Failed to read the catalogue', error));
      }
      if (step.synced || event.type === 'start-failed') setRedownloading(false);
      if (step.error !== undefined) setError(step.error);
    }
    void startCatalogueSync(session, connector, searchFields).then(({ db, replication, stockLevels, health }) => {
      if (cancelled) return;
      collection = db.products;
      setProductsCollection(db.products);
      subscriptions.push(db.products.find().$.subscribe((docs) => {
        if (!cancelled) setProducts(docs.map((doc) => doc.toJSON()));
      }));
      subscriptions.push(stockOverlay$(stockLevels).subscribe((overlay) => {
        if (!cancelled) setStockOverlay(overlay);
      }));
      subscriptions.push(stockOverlayAsOf$(stockLevels).subscribe((asOf) => {
        if (!cancelled) setStockOverlayAsOf(asOf);
      }));
      subscriptions.push(replication.notice$.subscribe((notice) => {
        feed({ type: 'notice', notice });
      }));
      subscriptions.push(replication.active$.subscribe((active) => {
        feed({ type: 'active', active });
      }));
      subscriptions.push(replication.error$.subscribe((error) => {
        feed({ type: 'error', error });
      }));
      subscriptions.push(replication.received$.subscribe(() => {
        feed({ type: 'received' });
      }));
      if (health) subscriptions.push(health.subscribe(({ status }) => {
        feed({ type: 'health', status });
      }));
    }).catch((error) => {
      feed({ type: 'start-failed', error });
    });
    return () => {
      cancelled = true;
      setProductsCollection(null);
      subscriptions.forEach((subscription) => subscription.unsubscribe());
      // Queued behind any pending start so its replication is stopped too.
      void stopCatalogueSync().catch((error) => console.warn('Failed to stop catalogue sync', error));
    };
  }, [session, connector, generation, searchFields, hold]);

  // Store health's Clear & re-download: the reset clears only the catalogue database, never the orders database.
  async function redownload(): Promise<'removed' | 'timed_out' | 'failed'> {
    if (redownloading) return 'removed';
    setRedownloading(true);
    setProductsCollection(null);
    const result = await removeCatalogueDatabaseWithin();
    setProducts([]);
    setLastSyncedAt(null);
    setLoadedProducts(null);
    setStockOverlay(undefined);
    setGeneration(current => current + 1);
    return result;
  }

  return { connector, products: overlaidProducts, searchText, productsCollection, loadedProducts, lastSyncedAt, error: error ? catalogueNoticeText(error, t) : null, refusal: error?.refusal ?? null, stockOverlay, stockOverlayAsOf, redownloading, redownload };
}
