/**
 * Hints from the Claude Desktop check of example 4 (2026-12-16): Claude
 * used uniprot_function (Swiss-Prot only) for 「注釈」 and stopped at 1 of
 * 29, and read the table files with other tools.
 */
import { describe, expect, it } from 'vitest';
import type { Plan } from '../src/plan/plan.js';
import { loadBundle } from '../src/recipes/loader.js';
import { NO_FILE_READING_JA, SERVER_INSTRUCTIONS_JA, UNREVIEWED_GO_HINT_JA, planStatusText, recipeLines } from '../src/tools/messages.js';

function plan(opId: string, withRows: number): Plan {
  return {
    id: 'p-test',
    created_at: '',
    updated_at: '',
    op: { kind: 'recipe', id: opId, short: opId, version: 1, sha256: '', title_ja: opId },
    params: {},
    steps: [{ endpoint: 'https://rdfportal.org/sib/sparql' }],
    source: { table: 't', column: 'uniprot' },
    counts: { n_distinct: 29, n_items: 29, n_rejected: 0, n_batches: 1 },
    state: 'done',
    result: {
      n_cached: 0, n_fetched: 29, n_pending: 0, n_with_rows: withRows, n_ambiguous: 0, n_rows: withRows,
      n_batches_sent: 1, n_batches_failed: 0, n_batches_empty: 0, unmatched_rows: 0, per_step: [], finished_at: '',
    },
  } as unknown as Plan;
}

describe('annotation hints', () => {
  it('list_recipes points from function text to GO terms', () => {
    const text = recipeLines(loadBundle().recipes.filter((r) => r.input.kind === 'uniprot' && r.use !== 'resolve'), 'uniprot');
    expect(text).toContain('recipe:uniprot_function はレビュー済み');
    expect(text).toContain(UNREVIEWED_GO_HINT_JA);
  });

  it('plan status for uniprot_function with misses mentions GO', () => {
    expect(planStatusText(plan('uniprot_function', 1))).toContain(UNREVIEWED_GO_HINT_JA);
    expect(planStatusText(plan('uniprot_function', 29))).not.toContain(UNREVIEWED_GO_HINT_JA);
    expect(planStatusText(plan('uniprot_go_terms', 1))).not.toContain(UNREVIEWED_GO_HINT_JA);
  });
});

describe('file reading', () => {
  it('server instructions ask not to read table files and to ask before other tools', () => {
    expect(SERVER_INSTRUCTIONS_JA).toContain(NO_FILE_READING_JA);
    expect(SERVER_INSTRUCTIONS_JA).toContain('了承');
    expect(Buffer.byteLength(SERVER_INSTRUCTIONS_JA, 'utf8')).toBeLessThan(1500);
  });
});

describe('plan status', () => {
  it('says where the values are once a plan has run', () => {
    expect(planStatusText(plan('uniprot_go_terms', 29))).toContain('export で書き出したファイル');
    expect(planStatusText({ ...plan('uniprot_go_terms', 29), state: 'planned', result: undefined } as unknown as Plan)).not.toContain('export で書き出したファイル');
  });

  it('counts other plans waiting on the same table', () => {
    expect(planStatusText(plan('uniprot_go_terms', 29), undefined, 2)).toContain('確認待ち（未送信）の計画がほかに 2件');
    expect(planStatusText(plan('uniprot_go_terms', 29))).not.toContain('確認待ち（未送信）の計画がほかに');
  });
});
