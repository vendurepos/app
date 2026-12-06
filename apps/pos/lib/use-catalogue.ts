import { useEffect, useMemo, useState } from 'react';
import { withStockOverlay, type TallyConnector } from '@tallyui/core';
import { stockOverlay$, stockOverlayAsOf$ } from '@tallyui/pos';
import type { RxCollection } from 'rxdb';
import type { Subscription } from 'rxjs';
import { catalogueConnector, removeCatalogueDatabaseWithin, startCatalogueSync, stopCatalogueSync } from './catalogue';
import { sessionKey, type Session } from './session';
import { searchFieldsText, useSearchFields } from './search-fields';
import { catalogueStatus, INITIAL_CATALOGUE_STATUS, type CatalogueError, type CatalogueEvent, type CatalogueRefusal } from './catalogue-status';

// One connector per store session (TallyUI #307): a shared instance would share its reconcile feeds across stores.
// The session key, not the session object, decides when it is rebuilt.
export function useCatalogueConnector(session: Session): TallyConnector;
export function useCatalogueConnector(session: Session | null): TallyConnector | null;
export function useCatalogueConnector(session: Session | null): TallyConnector | null {
  const key = session ? sessionKey(session) : null;
  const searchFields = useSearchFields(session);
  return useMemo(() => session ? catalogueConnector(session, searchFields) : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, searchFields]);
}

export function useCatalogue(session: Session): {
  connector: TallyConnector;
  products: any[];
  searchText: ReturnType<typeof searchFieldsText>;
  productsCollection: RxCollection | null;
  /** True once the catalogue sync now running has finished its first pull; false again whenever it restarts. */
  loaded: boolean;
  lastSyncedAt: Date | null;
  error: string | null;
  refusal: CatalogueRefusal | null;
  stockOverlay: ReadonlyMap<string, unknown> | undefined;
  stockOverlayAsOf: string | undefined;
  redownloading: boolean;
  redownload(): Promise<'removed' | 'timed_out' | 'failed'>;
} {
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
  const [loaded, setLoaded] = useState(false);
  const overlaidProducts = useMemo(() => products.map(doc => withStockOverlay(doc, connector.reconcile?.stock, stockOverlay)), [products, connector, stockOverlay]);

  useEffect(() => {
    setError(null);
    setLoaded(false);
    let cancelled = false;
    const subscriptions: Subscription[] = [];
    let catalogueState = INITIAL_CATALOGUE_STATUS;
    function feed(event: CatalogueEvent) {
      if (cancelled) return;
      const step = catalogueStatus(catalogueState, event);
      catalogueState = step.state;
      if (step.synced) { setLastSyncedAt(new Date()); setLoaded(true); }
      if (step.synced || event.type === 'start-failed') setRedownloading(false);
      if (step.error !== undefined) setError(step.error);
    }
    void startCatalogueSync(session, connector, searchFields).then(({ db, replication, stockLevels, health }) => {
      if (cancelled) return;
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
  }, [session, connector, generation, searchFields]);

  // Store health's Clear & re-download: the reset clears only the catalogue database, never the orders database.
  async function redownload(): Promise<'removed' | 'timed_out' | 'failed'> {
    if (redownloading) return 'removed';
    setRedownloading(true);
    setProductsCollection(null);
    const result = await removeCatalogueDatabaseWithin();
    setProducts([]);
    setLastSyncedAt(null);
    setLoaded(false);
    setStockOverlay(undefined);
    setGeneration(current => current + 1);
    return result;
  }

  return { connector, products: overlaidProducts, searchText, productsCollection, loaded, lastSyncedAt, error: error?.text ?? null, refusal: error?.refusal ?? null, stockOverlay, stockOverlayAsOf, redownloading, redownload };
}
