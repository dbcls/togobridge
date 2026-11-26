# Example 2: DEG list pathway / GO analysis

Annotate an RNA-seq differentially expressed gene (DEG) list — which
already carries UniProt accessions — with GO terms. This tutorial skips
`resolve` entirely and goes straight to the curated UniProt builder via
`enrich`.

## What you'll exercise

- The shortest path through `enrich`: a column that already contains
  canonical IDs (UniProt accessions) is enriched directly, without
  `resolve`.
- `enrich`'s **curated path** (the `uniprot/go_terms` builder) doing the
  full pull-and-join.
- Categorical-attribute aggregation — GO IDs are strings, so the
  aggregator emits `*_n_unique` + a sorted `*_values` list instead of
  median / IQR.
- Silent-failure detection via `n_lit` — `INS` (P01308) sits apart from
  the rest of the list and is the row most likely to trip the
  enrichment-rate warning.

## Data

File: `deg_list.csv` (16 rows)

| Column | Type | Description |
| --- | --- | --- |
| `gene_symbol` | string | HGNC gene symbol (for display, not the join key) |
| `uniprot_id` | string | UniProt accession (the join key, human) |
| `log2_fold_change` | float | log2 fold change of the DEG |
| `adj_p_value` | float | multiple-testing-adjusted p-value |

The list is an oncology-flavored gene set (EGFR, TP53, BRCA1, KRAS, MYC,
... PTEN, BCL2, CASP3). The last row, `INS` (insulin, P01308), is a
deliberate outlier — it lets you watch the enrichment-rate warning
behave when one row falls out of the pattern.

## Workflow

1. **Ingest** — load the CSV into a DuckDB table named `deg_list`.
2. **Enrich** — using `uniprot_id` as the key, call the
   `uniprot/go_terms` curated builder.
3. **Record enrichment** — pull (UniProt accession → multiple GO IDs),
   aggregate per accession into `n_unique` + sorted `values`, and LEFT
   JOIN onto `deg_list`.
4. **Summarize** — row counts, per-column missing rate, plus the
   enrichment overlay (`n_lit` distribution, enrichment rate).

You can also try `uniprot/name` (recommended_name + organism_name + taxid)
or `uniprot/keywords` (keyword_id + keyword_name + keyword_category) on
the same data — both are curated.

## Example prompts (Claude Desktop)

```
Ingest this CSV as `deg_list`, then enrich the `uniprot_id` column with
GO terms from UniProt and summarize.
```

To pull multiple attribute groups in sequence:

```
For `deg_list.uniprot_id`, run enrich for UniProt name
(recommended_name + organism) and again for GO terms.
```

To try `uniprot/keywords`:

```
Enrich `deg_list` with UniProt keywords, then summarize and tell me
which keyword categories dominate the up-regulated genes.
```

## Expected results

- **Enrichment rate**: ~94% (15 of 16 rows get GO terms; `INS` may be
  the one row that misses out, depending on the cache).
  - On a live run, UniProt actually does carry GO terms for `INS`, so
    you may see closer to 100% — the captured-CSV test scenario
    omits it on purpose.
- **New columns**: `go_id_n_unique` (count per gene) and `go_id_values`
  (the sorted GO ID list as a string).
- **`summarize` warnings**: if any row sees its enrichment rate drop
  below 90%, it surfaces as a `low_support` warning.
- **If you ran `uniprot/name` instead**: you get `recommended_name`
  (e.g. *"Epidermal growth factor receptor"*), `organism_name`
  (*"Homo sapiens"*), `organism_taxid` (*"9606"*).

## Related tests and source

- `tests/pathway.test.ts` — E2E test for this scenario using a captured
  GO CSV (no network required).
- `src/sparql.ts` `buildUniprotGoTermsQuery()` — the SPARQL builder
  used here.
- `tests/enrich_curated.test.ts` — examples of `uniprot/name` and
  `uniprot/keywords` in use.
