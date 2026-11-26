import { describe, expect, it } from 'vitest';
import { MODEL_RESULT_MAX_BYTES, modelText } from '../src/tools/result.js';

describe('modelText', () => {
  it('passes short text through', () => {
    const r = modelText('3件');
    expect(r.isError).toBeUndefined();
    expect(r.content[0]).toEqual({ type: 'text', text: '3件' });
  });

  it('withholds over-cap text instead of truncating it', () => {
    const big = 'P00533\n'.repeat(MODEL_RESULT_MAX_BYTES);
    const r = modelText(big);
    expect(r.isError).toBe(true);
    const text = (r.content[0] as { text: string }).text;
    expect(text).not.toContain('P00533');
  });
});
