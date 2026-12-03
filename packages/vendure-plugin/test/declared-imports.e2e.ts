import { readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
// @vendure/core depends on these directly: NestJS 11 in 3.6–3.7, NestJS 12 in 3.8.
// Vendure's own plugins import them without declaring them; a peer range would
// pull a second copy under one of the two lines.
const PROVIDED_BY_VENDURE_CORE = ['@nestjs/common', '@nestjs/core', '@nestjs/graphql'];
const imports = /(?:\b(?:import|export)(?!\s+type\b)\s*(?:[\w$]+\s*,?\s*)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?)?\s*from\s*|\bimport\s*|(?<!\btypeof\s+)\b(?:import|require)\s*\(\s*)(['"])([^'"\n]+)\1/g;
const files = readdirSync('src', { recursive: true, encoding: 'utf8' })
  .filter(file => /\.tsx?$/.test(file) && !/^vendored[\\/]/.test(file));
const serverPackages = new Set<string>();
const dashboardPackages = new Set<string>();
for (const file of files) {
  const packages = /^dashboard[\\/]/.test(file) ? dashboardPackages : serverPackages;
  for (const [, , name] of readFileSync(resolve('src', file), 'utf8').matchAll(imports)) {
    if (name.startsWith('.')) continue;
    if (packages === serverPackages && (name.startsWith('node:') || builtinModules.includes(name))) continue;
    packages.add(name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/'));
  }
}
describe('published runtime imports', () => {
  it('d1: declares every server package not provided by Vendure core', () => {
    const allowed = new Set([...Object.keys(manifest.peerDependencies), ...Object.keys(manifest.dependencies ?? {}), ...PROVIDED_BY_VENDURE_CORE]);
    expect([...serverPackages].filter(name => !allowed.has(name))).toEqual([]);
  });
  it('d2: covers the server and dashboard runtime packages', () => {
    expect([...serverPackages]).toEqual(expect.arrayContaining(['@nestjs/common', '@nestjs/core', '@nestjs/graphql', '@vendure/core', 'typeorm']));
    expect(serverPackages.has('@vendure/common')).toBe(false);
    expect([...dashboardPackages]).toEqual(expect.arrayContaining(['react', '@vendure/dashboard']));
    expect([...dashboardPackages].filter(name => name !== 'react' && !name.startsWith('@vendure/'))).toEqual([]);
  });
  it('d3: installed Vendure core directly depends on every provided package', () => {
    const { dependencies } = JSON.parse(readFileSync('node_modules/@vendure/core/package.json', 'utf8'));
    expect(Object.keys(dependencies)).toEqual(expect.arrayContaining(PROVIDED_BY_VENDURE_CORE));
  });
});
