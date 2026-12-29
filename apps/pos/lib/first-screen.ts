// Everything the first screen (demo card or sign-in) uses of @tallyui/components. Metro does not tree-shake, so one
// import from the package puts all of it in the JavaScript index.html loads; the web build therefore takes
// first-screen.web.ts, which names each file. tsc, vitest and native use this file. first-screen.test.ts keeps the
// two lists equal.
export {
  Button, Card, CardContent, CardHeader, CardTitle, FontProvider, HStack, I18nProvider, ICON_SETS, ICON_SETTINGS,
  IconSetProvider, Input, InputField, Label, resolveIconSet, ScaleProvider, Text, useT, VStack,
} from '@tallyui/components';
