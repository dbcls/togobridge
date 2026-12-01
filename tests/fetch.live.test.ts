// Live check of the fetch layer against RDF Portal. Opt-in: TOGOBRIDGE_LIVE=1 npm test
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HttpClient } from '../src/fetch/http.js';
import { runSparqlStep } from '../src/fetch/sparql.js';
import { DEFAULT_ALLOWED_ENDPOINTS } from '../src/settings.js';
import type { Bundle } from '../src/recipes/types.js';

const live = process.env['TOGOBRIDGE_LIVE'] === '1';

describe.skipIf(!live)('fetch layer (live)', () => {
  it('runs uniprot_go_terms over its test items', { timeout: 180_000 }, async () => {
    const bundle = JSON.parse(readFileSync('recipes/bundle.json', 'utf8')) as Bundle;
    const recipe = bundle.recipes.find((r) => r.id === 'uniprot_go_terms')!;
    const root = mkdtempSync(join(tmpdir(), 'togobridge-live-'));
    const client = new HttpClient({ allowedHosts: DEFAULT_ALLOWED_ENDPOINTS });
    const res = await runSparqlStep({ recipe, stepIndex: 0, items: recipe.test_items, storeRoot: root, client });
    expect(res.state).toBe('done');
    for (const it of recipe.test_items) expect(res.results.get(it)?.length ?? 0).toBeGreaterThan(0);
    expect(res.unmatched_rows).toBe(0);
  });
});
