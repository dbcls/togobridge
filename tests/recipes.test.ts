import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { BindError, bindItems, bindValues, normalizeItem, partitionItems, valuesItems } from '../src/recipes/bind.js';
import { anchorToValues, dropLimit, ensureSelected, RecipeError } from '../src/recipes/build.js';
import type { Bundle } from '../src/recipes/types.js';

const Q = `SELECT ?p ?x WHERE {
  VALUES ?p { <http://ex/A> }   # anchor
  VALUES ?t { <http://ex/T> }
  ?p <http://ex/q> ?x .
}`;

describe('binder', () => {
  it('replaces only the named VALUES block', () => {
    const out = bindValues(Q, 'p', '<http://ex/{item}>', ['B1', 'C2'], '[A-Z][0-9]');
    expect(valuesItems(out, 'p')).toEqual(['<http://ex/B1>', '<http://ex/C2>']);
    expect(valuesItems(out, 't')).toEqual(['<http://ex/T>']);
    expect(out.endsWith('?p <http://ex/q> ?x .\n}')).toBe(true);
  });

  it.each(['B1> } ?s ?p ?o . { <x', 'b1', '', 'B1 C2', 'B1\n'])('refuses an item outside the pattern: %j', (item) => {
    expect(() => bindValues(Q, 'p', '<http://ex/{item}>', [item], '[A-Z][0-9]')).toThrow(BindError);
  });

  it('partitions items before anything is sent', () => {
    expect(partitionItems(['P01308', 'p01308', 'P01308-2', 'X'], '[OPQ][0-9][A-Z0-9]{3}[0-9]')).toEqual({
      ok: ['P01308'],
      rejected: ['p01308', 'P01308-2', 'X'],
    });
  });
});

const EXAMPLE = `PREFIX up: <http://purl.uniprot.org/core/>
PREFIX uniprot: <http://purl.uniprot.org/uniprot/>
SELECT ?goTerm ?label
WHERE {
  GRAPH <http://sparql.uniprot.org/uniprot> {
    uniprot:P01308 up:classifiedWith ?goTerm .
  }
  OPTIONAL { <http://purl.uniprot.org/uniprot/P01308> up:x ?y }   # an IRI form is left alone
}
ORDER BY ?label
LIMIT 50`;

describe('build-time transforms (MIE examples used as published)', () => {
  it('turns a fixed anchor into VALUES and selects the variable', () => {
    const q = anchorToValues(EXAMPLE, 'uniprot:P01308', 'protein');
    expect(q).toContain('SELECT ?protein ?goTerm ?label');
    expect(q).toContain('VALUES ?protein { uniprot:P01308 }');
    expect(q).toContain('?protein up:classifiedWith ?goTerm');
    expect(q).toContain('<http://purl.uniprot.org/uniprot/P01308> up:x');
    expect(valuesItems(q, 'protein')).toEqual(['uniprot:P01308']);
  });

  it('does not touch a longer token that starts with the anchor', () => {
    const q = anchorToValues('SELECT ?x WHERE { uniprot:P01308 ?p ?x . uniprot:P01308-2 ?p ?x }', 'uniprot:P01308', 'v');
    expect(q).toContain('uniprot:P01308-2 ?p ?x');
  });

  it('refuses aggregates and missing anchors', () => {
    expect(() => anchorToValues('SELECT (COUNT(*) AS ?n) WHERE { a:b ?p ?o } GROUP BY ?p', 'a:b', 'v')).toThrow(RecipeError);
    expect(() => anchorToValues(EXAMPLE, 'uniprot:Q99999', 'v')).toThrow(RecipeError);
  });

  it('ensureSelected and dropLimit', () => {
    expect(ensureSelected('SELECT DISTINCT ?a WHERE { VALUES ?b {1} }', 'b')).toBe('SELECT DISTINCT ?b ?a WHERE { VALUES ?b {1} }');
    expect(ensureSelected('SELECT * WHERE {}', 'b')).toBe('SELECT * WHERE {}');
    expect(dropLimit(EXAMPLE)).not.toMatch(/LIMIT/);
  });
});

describe('recipes/bundle.json', () => {
  const bundle = JSON.parse(readFileSync('recipes/bundle.json', 'utf8')) as Bundle;

  it('entries carry a matching sha256 and bind their own test items', () => {
    for (const r of bundle.recipes) {
      const { sha256, ...rest } = r;
      expect(createHash('sha256').update(JSON.stringify(rest), 'utf8').digest('hex')).toBe(sha256);
      for (const s of r.steps) {
        if (s.type !== 'sparql') continue;
        expect(s.endpoint).toMatch(/^https:\/\//);
        // As at run time: normalized, distinct items.
        const q = bindItems(s.query, s.bind, r.test_items, r.input.pattern);
        expect(valuesItems(q, s.bind.variable)).toHaveLength(new Set(r.test_items.map((t) => normalizeItem(s.bind.normalize, t))).size);
      }
    }
  });
});
