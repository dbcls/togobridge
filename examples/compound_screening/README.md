# Example 1: Compound screening (kinase inhibitors)

Take a small screening result containing free-text compound names plus
experimental IC50 values, and compare it against literature IC50 values
from ChEMBL. This tutorial walks through `resolve` → `enrich` →
`summarize` in order.

## What you'll exercise

- `resolve`'s HIGH / MEDIUM / UNRESOLVED confidence tiers (the internal
  codes `TGB-cmpd-001/002` are designed to land in UNRESOLVED).
- `enrich`'s **curated path** (the `chembl/ic50_nM` builder) doing the
  full pull-and-join.
- `summarize`'s numeric statistics + Tukey outlier flags + the
  resolution overlay.
- Automatic snapshot persistence — every recorder call schedules a
  500ms-debounced auto-save to `${WORKSPACE}/togobridge-snapshot/`.

## Data

File: `compound_screening.csv` (16 rows)

| Column | Type | Description |
| --- | --- | --- |
| `compound_name` | string | Free-text compound name (lowercase, internal codes mixed in) |
| `plate_id` | string | Assay plate ID (`A` / `B`) |
| `replicate` | int | Replicate number within the same plate |
| `ic50_nM_experimental` | float | Experimentally measured IC50 (nanomolar) |

Compounds: imatinib / erlotinib / gefitinib / sunitinib / dasatinib
(all have known ChEMBL IDs), plus `TGB-cmpd-001` / `TGB-cmpd-002` (made-up
internal codes that should fail to resolve).

## Workflow

1. **Ingest** — load the CSV into a DuckDB table named `screening`.
2. **Resolve** — extract the unique compound names and have Claude call
   `search_chembl_molecule` per label.
3. **Record resolution** — classify each hit as HIGH / MEDIUM /
   UNRESOLVED, persisted as `compound_resolution`.
4. **Enrich** — for the resolved ChEMBL IDs, fetch literature IC50
   values against EGFR (CHEMBL203) using the `chembl/ic50_nM` builder.
5. **Record enrichment** — aggregate the literature IC50 values (median
   + IQR), then LEFT JOIN onto `screening`.
6. **Summarize** — row counts, per-column missing rate, numeric stats,
   plus the resolution / enrichment overlays.

## Example prompts (Claude Desktop)

Quickest one-shot:

```
Ingest this CSV as `screening`, resolve compound_name against ChEMBL,
then enrich with IC50 vs EGFR (CHEMBL203) and finally summarize.
```

Step-by-step, when you want to watch each phase:

```
1) Ingest this CSV into a table called `screening`.
```

```
2) Resolve the `compound_name` column against ChEMBL small molecules.
```

```
3) For the resolved ChEMBL IDs, enrich with literature IC50 values
   against EGFR (CHEMBL203).
```

```
4) Summarize the `screening` table so I can compare experimental vs
   literature IC50.
```

## Expected results

- **Resolution rate**: ~71% (5 HIGH, 2 UNRESOLVED out of 7 unique
  compounds).
- **Enrichment**: four new columns appear —
  `lit_ic50_nM_median` / `lit_ic50_nM_q25` / `lit_ic50_nM_q75` / `n_lit`.
- **Outlier example**: imatinib's experimental IC50 (210–235 nM) sits
  near the upper end of reported EGFR values — `summarize` should flag it
  as a Tukey-fence outlier on at least one side.
- **UNRESOLVED rows**: `TGB-cmpd-001/002` rows remain with `chembl_id IS
  NULL` and carry no literature values.

## Related tests and source

- `tests/enrich.test.ts` — E2E test using captured CSV (no network
  required) that mirrors this exact scenario.
- `tests/resolve.test.ts` — resolve logic in isolation.
- `src/sparql.ts` `buildChemblIc50nMQuery()` — the SPARQL builder used
  here.
