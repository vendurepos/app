import { expect, it, vi } from 'vitest';
import { englishT, SESSION_ENDED_TEXT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { catalogueNoticeText } from './catalogue-notice';
import type { CatalogueNoticeCode } from './catalogue-status';
import { POS_ACCESS_REFUSED_TEXT } from './sign-in';

const keyT = ((key: string) => 't:' + key) as AppT;

it.each([
  [{ code: 'session_ended', refusal: 'session_ended' }, 't:vendurepos.catalogue_notice.session_ended', SESSION_ENDED_TEXT],
  [{ code: 'access_refused', refusal: 'access_refused' }, 't:vendurepos.sign_in_error.access_refused', POS_ACCESS_REFUSED_TEXT],
  [{ code: 'storage_stopped', refusal: null }, 't:vendurepos.catalogue_notice.storage_stopped', 'Local storage stopped responding. Reload this page.'],
  [{ code: 'storage_unavailable', refusal: null }, 't:vendurepos.storage_start.unavailable', "This browser window can't keep VendurePOS's data, as in a private window. Open VendurePOS in a normal window."],
  [{ code: 'storage_held', refusal: null }, 't:vendurepos.storage_start.held', 'VendurePOS is open in another tab. Close it, then reload this page.'],
  [{ code: 'storage_updated', refusal: null }, 't:vendurepos.storage_start.updated', 'VendurePOS was updated while this page was open. Reload this page.'],
  [{ code: 'storage_start', refusal: null }, 't:vendurepos.storage_start.worker', "Local storage didn't start. Reload this page."],
] as const)('reads the notice key %s and keeps its English', (notice, key, english) => {
  expect(catalogueNoticeText(notice, keyT)).toBe(key);
  expect(catalogueNoticeText(notice, englishT)).toBe(english);
});

it('words an unknown code as a session-ended notice', () => {
  expect(catalogueNoticeText({ code: 'gone' as CatalogueNoticeCode, refusal: null }, keyT)).toBe('t:vendurepos.catalogue_notice.session_ended');
});

it('returns a text error without translating it', () => {
  const t = vi.fn(keyT) as unknown as AppT;
  expect(catalogueNoticeText({ text: 'Pull failed', refusal: null }, t)).toBe('Pull failed');
  expect(t).not.toHaveBeenCalled();
});
