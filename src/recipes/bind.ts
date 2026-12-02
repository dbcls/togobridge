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
  // Strip comments, but not a '#' inside an IRI (hco/12/GRCh38#111803962-G-A) or a string.
  const body = (blocks[0]?.[1] ?? '').replace(/<[^>]*>|"(?:[^"\\]|\\.)*"|#[^\n]*/g, (m) => (m.startsWith('#') ? '' : m));
  return body.match(/<[^>]*>|"(?:[^"\\]|\\.)*"(?:\^\^\S+|@[\w-]+)?|\S+/g) ?? [];
}

export function bindValues(query: string, variable: string, term: string, items: readonly string[], pattern: string): string {
  if (!term.includes('{item}')) throw new BindError('term must contain {item}');
  if (items.length === 0) throw new BindError('no items');
  // An item must stay inside the term: no '>' etc. in an IRI, no quote in a literal.
  const unsafe = term.trimStart().startsWith('<') ? /[<>"{}|^`\\\s]/ : /["'\\\n\r]/;
  for (const it of items) {
    if (!fullMatch(pattern, it) || unsafe.test(it)) throw new BindError('item does not match the input pattern');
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

/**
 * A GRCh38 variant as written in tables: optional `chr`, chromosome, then
 * position, reference and alternate allele (VCF style, anchor base kept for
 * indels) separated by `-`, `:` or `_` (`>` or `/` also before the
 * alternate), or the hco local ID itself. Other notations (HGVS, `-` for
 * an empty allele) do not match and are never sent.
 */
export const GRCH38_VARIANT_PATTERN =
  '(?:[Cc][Hh][Rr])?(?:[1-9]|1[0-9]|2[0-2]|[XYxy]|[Mm][Tt]?)(?:[-:_]|/GRCh38#)[1-9][0-9]{0,8}[-:_][ACGTNacgtn]{1,1000}[-:_>/][ACGTNacgtn]{1,1000}';

const VARIANT_RE = /^(?:chr)?([0-9]+|[XY]|MT?)(?:[-:_]|\/GRCh38#)([0-9]+)[-:_]([ACGTN]+)[-:_>/]([ACGTN]+)$/i;

/** The parts of a GRCh38 variant (chromosome M becomes MT); undefined if it is not one. */
export function parseVariant(item: string): { chr: string; pos: string; ref: string; alt: string } | undefined {
  const m = VARIANT_RE.exec(item.trim());
  if (!m) return undefined;
  const chr = m[1]!.toUpperCase();
  return { chr: chr === 'M' ? 'MT' : chr, pos: m[2]!, ref: m[3]!.toUpperCase(), alt: m[4]!.toUpperCase() };
}

/** An item as sent and as matched against result keys. */
export function normalizeItem(n: BindNormalize | undefined, item: string): string {
  switch (n) {
    case 'lowercase':
      return item.toLowerCase();
    case 'grch38_variant': {
      const v = parseVariant(item);
      return v ? `${v.chr}/GRCh38#${v.pos}-${v.ref}-${v.alt}` : item;
    }
    default:
      return item;
  }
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
