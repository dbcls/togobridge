/**
 * The binder: the only run-time code that edits query text (CLAUDE.md hard
 * rules 3 and 5; docs/recipe_spec.md §4). It replaces the items of exactly
 * one single-variable `VALUES ?var { … }` block and, for `bif_or`, the
 * phrases of exactly one `bif:contains "'a' OR 'b'"` prefilter. Every item
 * must full-match the recipe's pattern first, so user data cannot change
 * the query's structure; items that do not match are returned as rejected,
 * never sent.
 */

import type { BindNormalize, StepBind } from './types.js';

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

/** An item as sent and as matched against result keys. */
export function normalizeItem(n: BindNormalize | undefined, item: string): string {
  return n === 'lowercase' ? item.toLowerCase() : item;
}

const BIF_RE = /bif:contains\s+"([^"\\]*)"/g;

/** The phrases of the one `bif:contains "'a' OR 'b'"` literal. */
export function bifItems(query: string): string[] {
  const m = [...query.matchAll(BIF_RE)];
  if (m.length !== 1) throw new BindError(`expected one bif:contains literal, found ${m.length}`);
  const body = (m[0]?.[1] ?? '').trim();
  const parts = body.split(/\s+OR\s+/);
  const out = parts.map((p) => /^'([^']*)'$/.exec(p.trim())?.[1]);
  if (out.some((x) => x === undefined)) throw new BindError(`bif:contains is not of the form 'a' OR 'b': ${body}`);
  return out as string[];
}

/** Replace the phrases of the one `bif:contains` literal. Items must already match the pattern. */
export function bindBifOr(query: string, items: readonly string[], pattern: string): string {
  if (items.length === 0) throw new BindError('no items');
  for (const it of items) {
    if (!fullMatch(pattern, it) || /['"\\*]/.test(it)) throw new BindError('item does not match the input pattern');
  }
  bifItems(query);
  const lit = items.map((it) => `'${it}'`).join(' OR ');
  return query.replace(BIF_RE, () => `bif:contains "${lit}"`);
}

/**
 * Bind a step's items: normalize (distinct after normalizing), check the
 * pattern, fill the VALUES block and, for `bif_or`, the text prefilter.
 */
export function bindItems(query: string, bind: StepBind, items: readonly string[], pattern: string): string {
  for (const it of items) {
    if (!fullMatch(pattern, it)) throw new BindError('item does not match the input pattern');
  }
  const sent = [...new Set(items.map((it) => normalizeItem(bind.normalize, it)))];
  const q = bindValues(query, bind.variable, bind.term, sent, pattern);
  return bind.kind === 'bif_or' ? bindBifOr(q, sent, pattern) : q;
}
