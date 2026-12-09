import { join, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { expandWorkspacePath } from '../src/workspace.js';

// resolve: on Windows a rooted path gets the current drive (D:\Users\someone).
const home = resolve(sep, 'Users', 'someone');

describe('expandWorkspacePath', () => {
  it('expands a saved literal ${HOME} (Claude Desktop stores the default unexpanded)', () => {
    expect(expandWorkspacePath('${HOME}/TogoBridge', home)).toBe(join(home, 'TogoBridge'));
  });

  it('expands the other MCPB path variables and ~', () => {
    expect(expandWorkspacePath('${DOCUMENTS}${/}tb', home)).toBe(join(home, 'Documents', 'tb'));
    expect(expandWorkspacePath('~/tb', home)).toBe(join(home, 'tb'));
  });

  it('defaults when unset, empty or an unfilled placeholder', () => {
    for (const raw of [undefined, '', '  ', '${user_config.workspace_dir}']) {
      expect(expandWorkspacePath(raw, home)).toBe(join(home, 'TogoBridge'));
    }
  });

  it('keeps absolute paths and takes relative ones from home, not cwd', () => {
    const abs = resolve(sep, 'data', 'tb');
    expect(expandWorkspacePath(abs, home)).toBe(abs);
    expect(expandWorkspacePath('tb', home)).toBe(join(home, 'tb'));
  });

  it('refuses an unknown variable instead of creating a folder named after it', () => {
    expect(() => expandWorkspacePath('${NOPE}/tb', home)).toThrow(/作業用フォルダ/);
  });
});
