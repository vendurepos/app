import { APP_EN, type AppT } from '../app-strings';

// English translator for unit tests: fills {name} as TallyUI's i18next does. A missing value prints undefined here; real i18next leaves {name} in place.
export const englishT: AppT = (key, values) => APP_EN[key].replace(/\{(\w+)\}/g, (_, name: string) => String(values?.[name]));
