# Recipe format (recipe_spec 1)

A **recipe** is a verified way to fetch one kind of attribute for a list of
identifiers, such as "GO terms for UniProt accessions". The server never
writes SPARQL: it runs recipes.

**Dependency direction.** Recipes reference SPARQL examples in TogoMCP's
published MIE files (`dbcls/togomcp`, `togo_mcp/data/mie/<db>.yaml`) by id and
never copy them. TogoMCP is only read; it knows nothing about TogoBridge and
is never changed for it (docs/specs.md §5.1, agreed with DBCLS 2026-11-27 as a
deviation from 仕様書2.1.2, explained in the report).

## 1. Files

| Path | What | Edited by |
|---|---|---|
| `recipes/<id>.yaml` | one recipe (source form, §2) | hand |
| `recipes/TOGOMCP_REF` | the TogoMCP git tag the bundle is built from | hand (deliberate bump) |
| `recipes/bundle.json` | all recipes, resolved (§3); shipped in the `.mcpb` | **generated**: `node scripts/build-recipes.mjs` |
| `docs/recipes.md` | one-page list of every step (recipes and the functions of `src/ops/registry.ts`) | **generated**: `npm run docs:recipes` |
| `src/recipes/bind.ts` | the run-time binder (§4) | hand |
| `src/recipes/build.ts` | build-time resolution and batch transforms (§3) | hand |
| `scripts/check-recipes.mjs` | live check (§5) | hand |
| `.github/workflows/recipes-drift.yml` | weekly rebuild against TogoMCP `main` + live check | hand |

## 2. Recipe (source form)

```yaml
recipe_spec: 1                 # bump only when this format changes meaning
id: uniprot_go_terms           # [a-z][a-z0-9_]{2,63}, unique
version: 1                     # bump when what the user gets changes
title_ja: UniProt ID から GO 用語を取得
summary_ja: …
input:
  kind: uniprot                # a column kind from src/table/classify.ts
  pattern: '…'                 # every item must full-match before it is sent
params:                        # optional values the user chooses (e.g. a target)
  - {name: target, label_ja: 標的, pattern: 'CHEMBL\d+',
     bind: {variable: target, term: '<http://rdf.ebi.ac.uk/resource/chembl/target/{item}>'}}
steps:
  - type: sparql
    source: {database: uniprot, example: go_label_pin}    # MIE file + example id
    bind:
      variable: protein        # the variable that will carry the items
      anchor: 'uniprot:P01308' # optional: the example's fixed term to turn into ?protein
      term: '<http://purl.uniprot.org/uniprot/{item}>'
      key_regex: 'http://purl\.uniprot\.org/uniprot/(?<item>[A-Z0-9]+)'  # JS syntax
    edits: [drop_limit]        # optional build-time edits
    batch_size: 200
  # - type: rest               # a named operation implemented in TogoBridge (§2.3)
  #   operation: togovar_frequency
  #   batch_size: 100
output:
  aggregate: list              # list | numeric_summary | first
  # unit: {var: units, value: nM}   # numeric_summary only (§2.2)
  # expand: chembl             # resolutions only, instead of aggregate (§2.1)
  columns:
    - {var: goTerm, name: go_id, transform: obo_curie}    # none | local_name | obo_curie | hco_variant
    - {var: label, name: go_label}
    # - {var: tommo_af, name: tommo_af, step: 1, type: number}   # a later step's column (§2.3)
test_items: [P01308, P69905]   # not benchmark subjects; each must return ≥ 1 row
```

### 2.1 Resolutions and the `bif_or` binder

A name resolution that runs an MIE example (docs/specs.md §5.4) is written
in the same format with `use: resolve`. It is built, hashed and checked
like a recipe, but `list_recipes` shows it apart from recipes and
`plan_fetch` runs it as `resolve:<id>`. Its output is `expand: <column
kind>` instead of `aggregate`: one row per match, and the first column
is a new identifier column that later plans can use. Example:
`recipes/compound_name.yaml`.

```yaml
use: resolve                   # default: recipe
bind:
  variable: brand
  kind: bif_or                 # values (default) | bif_or
  normalize: lowercase         # optional: items are sent and matched in this form
  term: '"{item}"'
  key_regex: '(?<item>.+)'     # a literal key: matched against its value
  # A typed or tagged literal works the same way: term '"{item}"^^xsd:string'
  # when the example writes "O75116"^^xsd:string (uniprot_reactome_pathways).
output:
  expand: chembl
```

- `kind: bif_or`: the example has one `VALUES ?variable {…}` block and one
  Virtuoso text prefilter `bif:contains "'a' OR 'b'"` naming the same
  items. The binder fills both with the batch. The build refuses the
  example if the prefilter's phrases differ from the `VALUES` items. The
  input pattern must exclude `'`, `"`, `\` and `*`; the binder refuses
  them anyway.
- `normalize: lowercase`: items are lower-cased and made distinct before
  binding, and a result key belongs to every item in the batch with that
  normal form. The table keeps its own spelling. The example's own items
  must already be in normal form.

### 2.2 Open variables and units (`chembl_ic50_by_target`)

- `bind.introduce: true`: the example uses the variable but neither fixes
  nor lists it (TogoMCP `chembl/target_activities` lists the target and
  leaves `?molecule` open). The build adds an empty `VALUES ?variable {}`
  after the first `WHERE {` and selects the variable. Binding the batch then
  narrows the example to those items: a subset of its rows, not a new
  query. The variable must occur in the WHERE clause (`?molecule` does not
  match `?moleculeLabel`) and must not have a `VALUES` block. Not with
  `anchor` or `bif_or`.
- `output.unit: {var, value}` (`numeric_summary` only): the statistics use
  only rows whose `var` is exactly `value`. Numeric rows in other units are
  counted in `<first column>_n_other_units` and never converted. ChEMBL has
  `ug.mL-1`, `/uM` and others next to `nM` for one target (EGFR,
  2026-12-02), and the example's own trap says to bind units when comparing
  values. An empty value is not a number (it used to count as 0).

### 2.3 Several steps, REST steps and variants (`togovar_jp_frequency_clinical`)

- A recipe with several steps sends **every item to every step** (unlike
  the fallback steps of functions such as gene-symbol resolution, where a
  later step gets only what earlier steps missed). Step 0 must be a SPARQL
  step; its rows go through `output.aggregate`, and `n` counts them.
- A column with `step: i` (i > 0) reads step i, which returns at most one
  row per item; the column takes that row's value, or is empty. `type:
  number` (later steps only) writes it as a number. Every later step needs
  at least one column. An item is あり if any step returned a row.
- `type: rest` names a fixed operation implemented in `src/fetch/`; no
  URLs or queries come from the recipe. The trial has one,
  `togovar_frequency` (input kind `grch38_variant`, `batch_size` ≤ 1000,
  default 100): one row per variant with `<panel>_af`, `_ac`, `_an`,
  `_filter` for each frequency panel TogoVar returns (`jga_wgs.jgad000758`
  becomes `jga_wgs_jgad000758`), `rs` and `tgv_id`, plus a summary of the
  Japanese panels (`jp_n_panels`, `jp_min_af`, `jp_max_af`,
  `jp_min_gnomad_ratio`, `jp_max_gnomad_ratio`; panel list in
  `src/fetch/togovar.ts`, specs §5.4). The build refuses
  other column vars. The bundle records its endpoint.
- `bind.normalize: grch38_variant`: `12-111803962-G-A`,
  `chr12:111803962:G>A`, `12_111803962_G_A` and the like become the hco
  local ID `12/GRCh38#111803962-G-A`, so `term`
  `<http://identifiers.org/hco/{item}>` gives TogoVar's variant IRI.
  Position and alleles are VCF style (an indel keeps its anchor base), as
  in the IRI and in the REST API; other notations (HGVS, `-` for an empty
  allele, rsIDs) do not match the input pattern and are never sent.
- `transform: hco_variant` writes a TogoVar variant IRI as
  `chr-pos-ref-alt` (`…/hco/12/GRCh38#111803962-G-A` → `12-111803962-G-A`),
  the form the recipe's input pattern accepts. The resolution `rsid`
  (`recipes/rsid.yaml`, `resolve:rsid`, TogoMCP example
  `togovar/rsid_consequence`) uses it, so its new column can be the input
  of `togovar_jp_frequency_clinical`. The build refuses unknown transforms.
- The binder refuses an item that would leave its term (`>`, `<`, `"`,
  space and the like in an IRI; a quote in a literal), whatever the input
  pattern allows. (A `#` inside an IRI in a `VALUES` block is not a
  comment.)

## 3. Build (example → batch query)

`scripts/build-recipes.mjs` reads the MIE files and `endpoints.csv` of
`TOGOMCP_REF` from GitHub (or `--mie-dir` for a local checkout) and, per
SPARQL step:

1. finds the example by id; it is used **as published**;
2. with `anchor`: replaces that exact token (not inside `<…>` IRIs, not a
   longer token such as `uniprot:P01308-2`) with `?variable`, inserts
   `VALUES ?variable { <anchor> }` after the first `WHERE {`, and adds the
   variable to the SELECT list. Aggregate queries (`GROUP BY`) are refused.
   With `introduce`: an empty `VALUES ?variable {}` is added (§2.2).
   Otherwise the example must already have one `VALUES ?variable {}`,
   and the variable is added to the SELECT list if missing;
3. applies `edits` (`drop_limit`);
4. checks the round trip (the example's own anchor, through `key_regex` and
   `term`, gives the same IRI or literal; for `bif_or`, the same query; with
   `introduce`, each test item maps back to itself), that every output `var`
   and the unit `var` are selected, and that every param has its `VALUES` block;
5. prepends PREFIXes the MIE file declares elsewhere; resolves the endpoint
   like TogoMCP's `run_sparql` (`endpoint_url` > `endpoint_name` > the
   database's row in `endpoints.csv`).

`bundle.json` records `togomcp_ref`, and per step `example_sha256` (the
example as published), `example_verified` (its checkable `verified:` keys),
`query` and `query_sha256` (with `introduce` also `check_query`, the example
as published with PREFIXes); each recipe has a `sha256` over its entry. The
send log records `id`, `version`, `sha256` and `query_sha256` with every send
(仕様書2.2（８）).

Where no example fits even after the transforms, the recipe waits until an
MIE example exists for its own sake, or is not made. (Reactome pathways of a
protein as rows waited until TogoMCP v2.36.0 added
`reactome/protein_pathway_list`; `protein_to_pathways` only counts them.
For DDBJ entries, `insdc_entry` uses `ddbj/entry_by_accession` for organism
and definition only: `sequence_metadata` is an aggregate (GROUP BY) and
cannot be batched, and `xdb_taxonomy` is fixed to the PHG division, so it
returns 0 rows for viral (VRL) entries such as RSV. Sequence length,
scientific name and rank, BioProject/BioSample and PubMed wait for an
example; docs/specs.md §5.7.)

## 4. The binder (run time)

The only run-time code that edits query text (`bindItems`): every item must
full-match `input.pattern` (params: their `pattern`); items that do not are
reported as unresolved and never sent; then the items (normalized, §2.1) of
the one `VALUES ?variable {…}` block are replaced by `term` with `{item}`
substituted, and for `bif_or` the phrases of the one `bif:contains` literal.
Batches of at most `batch_size`: a batch that fails in a way a smaller
request may not (a redirect, 413, 414, or a 502 left after retries) is sent
again in two halves, down to 5 items and at most three times in a row
(docs/specs.md §8). Choose `batch_size` from a measured request, not from
this fallback.

## 5. Checks

- `npm test`: binder and transform cases; `bundle.json` entries hash
  correctly and bind their own test items.
- CI: `build-recipes.mjs --check` (bundle matches `recipes/` and
  `TOGOMCP_REF`).
- Weekly `recipes-drift.yml`: rebuild against TogoMCP `main`, then
  `check-recipes.mjs`: for a REST step, every test item must return a row
  and every column of the step must be non-empty for at least one test
  item (no MIE example backs the step, so this is its only drift signal;
  the 2026-10 TogoVar reload renamed fields and left them silently empty);
  for a SPARQL step, the batch query with the example's own anchor must
  reproduce the example's `verified:` result (the transform kept the
  meaning; with `introduce`, `check_query` is run instead, since the
  transform only narrows it), and every test item must return rows. Params
  keep the example's own values in this check (e.g. target CHEMBL210), so
  test items are chosen to have rows for them. A failure opens or updates
  one issue in this repository. Bumping `TOGOMCP_REF` runs the same checks.

## 6. Correspondence with SPARQList and Tabulae (仕様書2.1.2)

| Recipe | SPARQList document | Tabulae layer-1 query |
|---|---|---|
| `title_ja`, `summary_ja` | heading and description | title / description comment |
| step `endpoint` | the `sparql` block's endpoint | `# Endpoint:` |
| step `query` + `bind` | a parameter substituted into `VALUES` | fixed `VALUES`, or none for a whole-dataset table |
| `output.columns` | the JavaScript formatter step | the result table's columns |
| `params` | further parameters | fixed values |

A converter is not part of the trial version.

## 7. Adding a recipe

1. Find the MIE example; decide `anchor` / `edits`. Pick `test_items` that
   are not TogoMCP benchmark subjects.
2. Write `recipes/<id>.yaml`; `npm run build && node scripts/build-recipes.mjs`.
3. `node scripts/check-recipes.mjs`; `npm run docs:recipes`; commit the
   recipe, `bundle.json` and `docs/recipes.md`.
