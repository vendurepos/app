import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
const semver = createRequire(resolve('package.json'))('semver');
const imports = /(?:\b(?:import|export)(?!\s+type\b)\s*(?:[\w$]+\s*,?\s*)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?)?\s*from\s*|\bimport\s*|(?<!\btypeof\s+)\b(?:import|require)\s*\(\s*)(['"])([^'"\n]+)\1/g;
const packages = new Set(readdirSync('src', { recursive: true, encoding: 'utf8' })
  .filter(file => /\.tsx?$/.test(file) && !/^vendored[\\/]/.test(file))
  .flatMap(file => Array.from(readFileSync(resolve('src', file), 'utf8').matchAll(imports), match => match[2]))
  .filter(name => !name.startsWith('.') && !name.startsWith('node:') && !builtinModules.includes(name))
  .map(name => name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/')));
describe('published runtime imports', () => {
  it('d1: declares every imported package', () => expect([...packages].filter(name => !manifest.peerDependencies[name] && !manifest.dependencies?.[name])).toEqual([]));
  it('d2: covers the server and dashboard runtime packages', () => {
    expect([...packages]).toEqual(expect.arrayContaining(['@nestjs/common', '@nestjs/core', '@nestjs/graphql', '@vendure/core', 'typeorm', 'react', '@vendure/dashboard']));
    expect(packages.has('@vendure/common')).toBe(false);
  });
  it('d3: installs exact peer versions within the required ranges', () => [...packages].filter(name => manifest.peerDependencies[name]).forEach(name => {
    const peerFile = resolve('node_modules', name, 'package.json');
    if (manifest.peerDependenciesMeta[name]?.optional && !existsSync(peerFile)) return;
    const { version } = JSON.parse(readFileSync(peerFile, 'utf8'));
    expect(semver.valid(version), name).toEqual(expect.any(String));
    if (!manifest.peerDependenciesMeta[name]?.optional) expect(semver.satisfies(version, manifest.peerDependencies[name]), name).toBe(true);
  }));
});
