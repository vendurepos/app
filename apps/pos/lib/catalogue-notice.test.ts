import { expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { catalogueNoticeText } from './catalogue-notice';
import { SESSION_ENDED_TEXT, type CatalogueNoticeCode } from './catalogue-status';
import { POS_ACCESS_REFUSED_TEXT } from './sign-in';

const keyT = ((key: string) => 't:' + key) as AppT;

it.each([
  [{ code: 'session_ended', refusal: 'session_ended' }, 't:vendurepos.catalogue_notice.session_ended', SESSION_ENDED_TEXT],
  [{ code: 'access_refused', refusal: 'access_refused' }, 't:vendurepos.sign_in_error.access_refused', POS_ACCESS_REFUSED_TEXT],
  [{ code: 'storage_stopped', refusal: null }, 't:vendurepos.catalogue_notice.storage_stopped', 'Local storage stopped responding. Reload this page.'],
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
