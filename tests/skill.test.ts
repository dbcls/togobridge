// The skill version (skill/togobridge-lite, specs §5.6): its frontmatter is
// what Claude reads before loading it, and the MIE examples it names must be
// the ones the extension's example-1 recipes use (and the drift check watches).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const skill = readFileSync('skill/togobridge-lite/SKILL.md', 'utf8');
const front = skill.split(/^---$/m)[1] ?? '';

describe('togobridge-lite skill', () => {
  it('has a name matching its folder and a description within the limit', () => {
    expect(front).toMatch(/^name: togobridge-lite$/m);
    const m = /description: >\n([\s\S]*?)\nmetadata:/.exec(front);
    const description = (m?.[1] ?? '').split(/\s+/).join(' ').trim();
    expect(description.length).toBeGreaterThan(100);
    expect(description.length).toBeLessThanOrEqual(1024);
  });

  it('names the same MIE examples as the example-1 recipes and the drift check', () => {
    const check = readFileSync('scripts/check-skill.mjs', 'utf8');
    for (const [recipe, example] of [
      ['recipes/compound_name.yaml', 'molecule_name_resolve'],
      ['recipes/chembl_ic50_by_target.yaml', 'target_activities'],
    ] as const) {
      expect(readFileSync(recipe, 'utf8')).toContain(`example: ${example}`);
      expect(skill).toContain(`**\`${example}\`**`);
      expect(check).toContain(`'${example}'`);
    }
  });

  it('names only TogoMCP tools that the drift check watches', () => {
    const check = readFileSync('scripts/check-skill.mjs', 'utf8');
    for (const tool of skill.match(/`(get_MIE_file|run_sparql|search_chembl_\w+)\(?/g) ?? []) {
      const name = tool.replace(/[`(]/g, '');
      expect(check).toContain(`'${name}'`);
    }
  });
});
