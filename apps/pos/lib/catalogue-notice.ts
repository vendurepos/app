import type { AppT } from './app-strings';
import type { CatalogueError } from './catalogue-status';
import { storageStartText } from './storage-start-failure';

/** 9.3av: the catalogue's own notice is worded here, at render, in the till's language; a server's message shows as sent. An unknown code reads as the session-ended line, the generic refusal. */
export function catalogueNoticeText(error: CatalogueError, t: AppT): string {
  if ('text' in error) return error.text;
  switch (error.code) {
    case 'access_refused': return t('vendurepos.sign_in_error.access_refused');
    case 'storage_stopped': return t('vendurepos.catalogue_notice.storage_stopped');
    case 'storage_unavailable': case 'storage_held': case 'storage_updated': case 'storage_start': return storageStartText(error.code, t);
    default: return t('vendurepos.catalogue_notice.session_ended');
  }
}
