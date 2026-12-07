import { APP_EN, type AppT } from '../app-strings';

// English translator for unit tests: fills {name} as TallyUI's i18next does, showing undefined for a missing value.
export const englishT: AppT = (key, values) => APP_EN[key].replace(/\{(\w+)\}/g, (_, name: string) => String(values?.[name]));
