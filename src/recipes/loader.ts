/**
 * Run-time recipe bundle (docs/recipe_spec.md §1). The server reads only
 * recipes/bundle.json shipped in the package; it is read on every call
 * (small) so that no process keeps a stale copy (specs §6.5).
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BUNDLE_SPEC, type Bundle, type BundleRecipe } from './types.js';

export function bundlePath(): string {
  return process.env['TOGOBRIDGE_RECIPE_BUNDLE'] ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'recipes', 'bundle.json');
}

export function loadBundle(): Bundle {
  const b = JSON.parse(readFileSync(bundlePath(), 'utf8')) as Bundle;
  if (b.bundle_spec !== BUNDLE_SPEC) throw new Error(`recipe bundle spec ${b.bundle_spec} is not supported`);
  return b;
}

export function findRecipe(b: Bundle, id: string): BundleRecipe | undefined {
  return b.recipes.find((r) => r.id === id);
}
