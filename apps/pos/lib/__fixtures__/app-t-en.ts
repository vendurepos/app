import { APP_EN, type AppPluralKey, type AppStringKey, type AppT } from '../app-strings';

// English translator for unit tests: fills {name} as TallyUI's i18next does. A missing value prints undefined here; real i18next leaves {name} in place.
// Plural pairs: a base key with a numeric count reads _one or _other by English plural rules.
// Without a numeric count, i18next returns the raw base key, but this translator throws. AppT refuses that call.
export const englishT: AppT = (key: AppStringKey | AppPluralKey, values?: Record<string, string | number>) => {
  const form = typeof values?.count === 'number' && `${key}_one` in APP_EN
    ? `${key}_${new Intl.PluralRules('en').select(values.count)}` : key;
  return APP_EN[form as AppStringKey].replace(/\{(\w+)\}/g, (_, name: string) => String(values?.[name]));
};

// The session-ended notice as the catalogue words it in English (9.3bp: the old SESSION_ENDED_TEXT constant is gone).
export const SESSION_ENDED_TEXT = APP_EN['vendurepos.catalogue_notice.session_ended'];
