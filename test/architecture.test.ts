import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const sourceRoot = path.resolve('src');
const allowedDependencies: Readonly<Record<string, ReadonlySet<string>>> = {
  domain: new Set(['domain']),
  ports: new Set(['domain', 'ports']),
  application: new Set(['domain', 'ports', 'application']),
  adapters: new Set(['domain', 'ports', 'application', 'adapters']),
};

describe('clean architecture boundaries', () => {
  it('keeps dependencies pointing inward', async () => {
    const violations: string[] = [];
    for (const file of await typescriptFiles(sourceRoot)) {
      const sourceLayer = layerOf(file);
      if (!sourceLayer) continue;
      const source = await readFile(file, 'utf8');
      for (const specifier of relativeImports(source)) {
        const targetLayer = layerOf(path.resolve(path.dirname(file), specifier));
        if (targetLayer && !allowedDependencies[sourceLayer]?.has(targetLayer)) {
          violations.push(
            `${path.relative(sourceRoot, file)} imports ${targetLayer} through ${specifier}`,
          );
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

async function typescriptFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => {
      const target = path.join(directory, entry.name);
      return entry.isDirectory()
        ? typescriptFiles(target)
        : Promise.resolve(entry.name.endsWith('.ts') ? [target] : []);
    }),
  );
  return nested.flat();
}

function relativeImports(source: string): string[] {
  return [...source.matchAll(/\bfrom\s+['"](\.[^'"]+)['"]/g)].map((match) => match[1] ?? '');
}

function layerOf(file: string): string | undefined {
  const relative = path.relative(sourceRoot, file);
  if (relative.startsWith('..')) return undefined;
  return relative.split(path.sep)[0];
}
