const { getDefaultConfig } = require('expo/metro-config');
const { withUniwindConfig } = require('uniwind/metro');
const fs = require('fs');
const path = require('path');

const projectRoot = __dirname;
const monorepoRoot = path.resolve(projectRoot, '../..');

const config = getDefaultConfig(projectRoot);

config.watchFolders = [monorepoRoot];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(monorepoRoot, 'node_modules'),
];

// Bundle each published @tallyui/* package from its shipped src/.
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (/^@tallyui\/[^/]+$/.test(moduleName)) {
    const packageDir = fs.realpathSync(path.join(projectRoot, 'node_modules', moduleName));
    return { type: 'sourceFile', filePath: path.join(packageDir, 'src/index.ts') };
  }
  // A file inside such a package (lib/first-screen.web.ts): the same real path as through src/index.ts, so no module exists twice.
  const [, name, file] = /^(@tallyui\/[^/]+)\/(src\/.+)$/.exec(moduleName) ?? [];
  if (name) {
    const packageDir = fs.realpathSync(path.join(projectRoot, 'node_modules', name));
    return context.resolveRequest(context, path.join(packageDir, file), platform);
  }
  return context.resolveRequest(context, moduleName, platform);
};

// Uniwind must be the outermost wrapper.
module.exports = withUniwindConfig(config, { cssEntryFile: './global.css' });
