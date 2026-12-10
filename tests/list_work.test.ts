import { describe, expect, it } from 'vitest';

import type { Plan } from '../src/plan/plan.js';
import { formatWork, type WorkTable } from '../src/tools/list_work.js';
import { MODEL_RESULT_MAX_BYTES } from '../src/tools/result.js';

const long = 'とても長い日本語のファイル名から作られた表の名前'.repeat(4);

function tables(n: number): WorkTable[] {
  return Array.from({ length: n }, (_, i) => ({ name: `${long}_${i}`, rows: 5000 + i, confirmed: i % 2 === 0 }));
}

function plans(n: number): Plan[] {
  return Array.from(
    { length: n },
    (_, i) =>
      ({
        id: `p-20261210-${String(i).padStart(4, '0')}`,
        state: i % 3 === 0 ? 'partial' : 'planned',
        op: { id: 'recipe:uniprot_reactome_pathways' },
        source: { table: `${long}_${i}` },
        counts: { n_items: 12345 },
      }) as unknown as Plan,
  );
}

describe('list_work size', () => {
  it('stays under the cap with many tables and plans with long names', () => {
    const text = formatWork(tables(200), plans(200));
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(MODEL_RESULT_MAX_BYTES);
    expect(text).toMatch(/^TogoBridge \d+\.\d+\.\d+/);
    expect(text).toContain('作業中の表（200件）');
    expect(text).toMatch(/（ほか\d+件）/);
    // The newest plan is shown.
    expect(text).toContain('p-20261210-0199');
  });

  it('lists everything when it fits', () => {
    const text = formatWork(tables(2).map((t, i) => ({ ...t, name: `t${i}` })), []);
    expect(text).toContain('作業中の表（2件）\n- t0: 5000行、列の役割は確定済み\n- t1: 5001行、列の役割は未確定');
    expect(text).not.toContain('ほか');
  });
});
