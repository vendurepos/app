import { APP_EN, type AppStringKey, type AppT } from '../app-strings';

// English translator for unit tests: fills {name} as TallyUI's i18next does. A missing value prints undefined here; real i18next leaves {name} in place.
// Plural pairs: a base key with a numeric count reads _one or _other by English plural rules.
export const englishT: AppT = (key, values) => {
  const form = typeof values?.count === 'number' && `${key}_one` in APP_EN
    ? `${key}_${new Intl.PluralRules('en').select(values.count)}` : key;
  return APP_EN[form as AppStringKey].replace(/\{(\w+)\}/g, (_, name: string) => String(values?.[name]));
};
