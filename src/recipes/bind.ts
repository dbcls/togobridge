/**
 * The binder: the only run-time code that edits query text (CLAUDE.md hard
 * rules 3 and 5; docs/recipe_spec.md §4). It replaces the items of exactly
 * one single-variable `VALUES ?var { … }` block. Every item must full-match
 * the recipe's pattern first, so user data cannot change the query's
 * structure; items that do not match are returned as rejected, never sent.
 */

export class BindError extends Error {}

function blockRe(variable: string): RegExp {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) throw new BindError(`bad variable ${variable}`);
  return new RegExp(`VALUES\\s+\\?${variable}\\s*\\{([^{}]*)\\}`, 'g');
}

export function fullMatch(pattern: string, s: string): boolean {
  return new RegExp(`^(?:${pattern})$`, 'u').test(s);
}

/** Items (as written) of the one `VALUES ?variable {…}` block. */
export function valuesItems(query: string, variable: string): string[] {
  const blocks = [...query.matchAll(blockRe(variable))];
  if (blocks.length !== 1) throw new BindError(`expected one VALUES ?${variable} block, found ${blocks.length}`);
  const body = (blocks[0]?.[1] ?? '').replace(/#[^\n]*/g, '');
  return body.match(/<[^>]*>|"(?:[^"\\]|\\.)*"(?:\^\^\S+|@[\w-]+)?|\S+/g) ?? [];
}

export function bindValues(query: string, variable: string, term: string, items: readonly string[], pattern: string): string {
  if (!term.includes('{item}')) throw new BindError('term must contain {item}');
  if (items.length === 0) throw new BindError('no items');
  for (const it of items) {
    if (!fullMatch(pattern, it)) throw new BindError('item does not match the input pattern');
  }
  const rendered = items.map((it) => term.split('{item}').join(it)).join(' ');
  let n = 0;
  const out = query.replace(blockRe(variable), (m) => {
    n++;
    return `${m.slice(0, m.indexOf('{'))}{ ${rendered} }`;
  });
  if (n !== 1) throw new BindError(`expected one VALUES ?${variable} block, found ${n}`);
  return out;
}

/** Split items into those that may be sent and those that may not. */
export function partitionItems(items: readonly string[], pattern: string): { ok: string[]; rejected: string[] } {
  const ok: string[] = [];
  const rejected: string[] = [];
  for (const it of items) (fullMatch(pattern, it) ? ok : rejected).push(it);
  return { ok, rejected };
}
