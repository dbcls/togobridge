# TogoBridge trial version: implementation specification (draft)

Status: draft, 2026-11-26. Contract: 仕様書「LLM活用 実験データ統合解析ツール（TogoBridge）試行版開発」,
delivery 2027-03-19. Section references of the form 「仕様書2.2（８）」 point to that document.

## 1. Scope

### 1.1 In scope

Three worked examples (仕様書2.1.1, 表2):

| Example | Input column | Steps | Output |
|---|---|---|---|
| 1. Compound screen | compound name | name → ChEMBL ID; recipe `chembl_ic50_by_target` | known IC50 (median, IQR, n) per compound vs. a chosen target |
| 2. DEG list | UniProt accession or gene symbol | (symbol → UniProt); recipes `uniprot_go_terms`, `uniprot_reactome_pathways` | GO terms and pathways per gene; pathway counts |
| 3. Gene/variant list | gene symbol or variant | (symbol → approved symbol); recipe `togovar_jp_frequency_clinical` (SPARQL step + TogoVar REST step) | Japanese population frequency and clinical significance (incl. ClinVar-derived) |

Common: human gene symbol → NCBI Gene / UniProt via TogoID on HGNC approved
symbols, with HGNC previous symbols and aliases as fallback.

Note (2026-11-26, from the TogoMCP MIE files): TogoVar allele frequencies
are not in the TogoVar SPARQL endpoint (MIE `togovar` gotcha
`no_frequencies`, checked 2026-10-09); they are REST-only. The
procurement specification is final and is not changed. Its 2.1.1 already
requires confirming, with DBCLS, that each database yields the needed
information; this finding is settled there (first monthly meeting) and
recorded in the report's design decisions (仕様書2.4). The recipe
`togovar_jp_frequency_clinical` stays one of the four SPARQL recipes of
仕様書2.1.2: its SPARQL step (variant selection and ClinVar significance,
built from MIE examples) is followed by a declared REST step for the
frequencies (§5.2, "Multi-step recipes").

### 1.2 Out of scope (trial version)

Arbitrary or LLM-authored SPARQL; databases outside 表2; plotting and
statistical tests; clients other than Claude Desktop; verification against
TogoPackage-hosted endpoints (only the endpoint override setting exists);
RDF export.

### 1.3 Acceptance checks that shape the design

- A non-terminal user installs and starts (仕様書1.).
- Model context use is roughly constant from 100 to 5,000 rows (仕様書2.2（６）, measured in 2.3.2).
- All three examples run end to end on macOS and Windows 11 (仕様書7.). Met on Windows 11 with 0.0.13 (2026-12-10/11, `docs/windows_check.md`).

## 2. Flow

Example 1 as the reference flow. "Model" means Claude; "user" means the researcher.

1. Model calls `open_table(path)`. TogoBridge ingests, infers roles, stores a
   manifest, and returns column names with roles and evidence (counts and
   ratios only). The column-confirmation view opens.
2. User confirms or edits roles in the view (app-only `set_column_roles`).
   Without MCP Apps, the user states corrections in chat and the model calls
   the model-visible `set_column_roles` with column names and roles only.
3. Model calls `plan_fetch(table, column, step="resolve:compound_name")`.
   TogoBridge collects distinct values, builds the plan (destination, count,
   query or API form), stores it, and opens the send-confirmation view with
   the full list. The model receives plan ID, destination, count.
4. User presses 送信する in the view, which calls app-only `run_plan`.
   Results go straight into DuckDB; the send log is appended. The model
   receives (via `get_plan_status` or the view's update message) counts:
   resolved, unresolved, rate.
5. Same for `step="recipe:chembl_ic50_by_target"` with parameter
   `target=CHEMBL203`.
6. Model calls `summarize(table)` → resolution rates, support counts,
   summary statistics, number of outliers and flagged rows (counts only).
7. Model calls `export(table, format="xlsx")` → path of the written file.
   Sheets: 結果, 未解決, 送信記録, 処理の来歴.

The session can be resumed: `list_work()` returns tables, plans and their
states from the snapshot.

## 3. Tool surface

Model-visible tools are few and ordered; each description names the next
tool to call (prototype lesson). App-only tools are hidden from the model.

| Tool | Visibility | Purpose | Returns to model |
|---|---|---|---|
| `open_table` | model | ingest + probe; opens column view | table name, rows, per-column role + evidence |
| `get_columns` | app | manifest with sample values, for the column view | (view only) |
| `set_column_roles` | app | confirm/edit roles; the view passes the result to the model context | names and roles |
| `list_recipes` | model | recipes, conversions and resolutions for a column's ID type | step ids (`recipe:…`, `convert:…`, `resolve:…`), titles, parameters |
| `plan_fetch` | model | build a plan for a `step` on a column (also one added by a conversion); opens send view | plan id, destination, n items |
| `get_plan` | app | the plan with its item list and query, for the send view | (view only) |
| `run_plan` | app; separate model tool in fallback | execute a confirmed plan | n ok / failed / pending |
| `discard_plan` | app | the user's 送信しない; deletes the item list | plan id |
| `get_plan_status` | model | state of a plan | counts, rates, warnings |
| `summarize` | model | audit values | counts, rates, stats, n outliers |
| `export` | model | write xlsx/csv | file path, sheet list |
| `list_work` | model | resume | tables, plans, states |

`plan_fetch` with `dry_run` semantics is the default: a plan never sends by
itself (試行モード, 仕様書2.2（８）). When the `confirm_before_send` setting is
off, `plan_fetch(..., execute=true)` runs immediately and still logs.

Result size cap: 2 KB of text per model-visible result, enforced in a
wrapper around `registerTool` and covered by tests.

## 4. Table layer

### 4.1 Ingest

- CSV/TSV: DuckDB `read_csv` with explicit `all_varchar=true` for the raw
  copy, then typed views. Ported from the prototype.
- XLSX: pure-JS reader (candidate: `exceljs`; evaluate SheetJS licence and
  distribution) → rows → DuckDB. Multi-sheet files ask for a sheet via the
  column view. `exceljs` read the spike workbook inside the bundle on macOS; DuckDB's `excel` extension also worked but downloads the extension over the network, so `exceljs` is the default.
- Files are opened read-only; the raw table is never modified.
- Where the file is (`src/workspace.ts` `resolveTablePath`, 2026-12-17):
  an absolute path, or one starting with `~`, is used as given; anything
  else is a file name (or relative path) in the workspace's `inbox`
  folder, which the server creates at start and `list_work` names.
  A name may not leave the inbox (`..`). When it is missing the model is
  told so, never what else the folder holds. Surrounding quotes (Windows
  「パスのコピー」) are dropped.
- BLAST hit tables (Web BLAST "Hit table (text)", `-outfmt 7`, also the
  comma-separated variant) are recognized by their `# blastn`-style first
  line, whatever the extension (Web BLAST names them `<RID>-Alignment.txt`).
  See §5.7.

### 4.2 Column roles (deterministic)

Roles: `identifier` (with `id_type`), `name` (free text to resolve),
`measurement`, `categorical`, `opaque`. Port `probe.ts` and extend:

- Column-name hints (`symbol`, `gene`, `uniprot`, `chembl`, `compound`,
  `IC50`, `log2FC`, `p_value`, …), weighted below value evidence.
- Numeric-only identifiers (NCBI Gene ID, PubChem CID): treated as
  `identifier` only with a name hint and integer-only values; otherwise
  `measurement` or `opaque`. Never sent unless confirmed.
- Censored values (`<10`, `>100`, `n.d.`, `NA`) count toward
  `measurement`, so such columns are never proposed as identifiers.
- Evidence returned to the model: ratios and counts only (e.g. "98% match
  UniProt accession pattern, 412 distinct"). Sample values appear only in
  the column view and are not written to the manifest for measurement
  columns (仕様書2.2（８）).

## 5. Recipes

### 5.1 Location and distribution (revised 2026-11-27)

**TogoMCP is not modified.** The dependency is one-way: TogoBridge reads
TogoMCP's published MIE files; TogoMCP does not know TogoBridge exists.
Agreed with DBCLS (山本さん, 2026-11-27) as a deviation from 仕様書2.1.2, to be
explained in the report (仕様書2.4):

| 仕様書2.1.2 says | TogoBridge does | Why |
|---|---|---|
| recipes in the TogoMCP repository | `recipes/*.yaml` in this repository | MIE authoring (mie-generator) must not be constrained by recipes |
| distributed from TogoMCP | `recipes/bundle.json` built here and shipped in the `.mcpb` | no TogoMCP server or deployment change |
| execution examples in TogoMCP's drift monitoring | scheduled workflow here, against TogoMCP `main`; failures open an issue in this repository | MIE edits never fail because of a recipe; recipe repair is TogoBridge's job |
| reference verified MIE examples, do not copy SPARQL | kept: recipes reference MIE examples by id | (unchanged) |

- Format: `docs/recipe_spec.md` (implemented 2026-11-27).
- Build: `scripts/build-recipes.mjs` fetches the MIE files of a **pinned TogoMCP
  tag** (raw GitHub), resolves each recipe, applies the batch transforms
  (§5.2) and writes `recipes/bundle.json` with the referenced query's
  sha256 and the tag. Bumping the tag is a deliberate TogoBridge change.
- Weekly drift job: the same build against TogoMCP `main`, then a live run
  of every recipe's test items; differences or empty results open an issue.
- MIE examples are used **as published**. Turning an example into a batch
  query (replace a fixed anchor IRI with a variable plus `VALUES`, add the
  variable to SELECT, drop `LIMIT`) is a build-time transform here, checked
  by running the transformed query with the example's own anchor and
  comparing with the example's `verified:` block. Where no example fits,
  the recipe waits until the MIE author adds an example for its own sake,
  or is dropped (as Reactome pathways per protein as rows did until
  TogoMCP v2.36.0 added `reactome/protein_pathway_list`).

### 5.2 Recipe format

**Superseded 2026-11-27 by §5.1 (TogoMCP untouched).** The TogoMCP branch
`feat/recipes` described below was not merged; the format moves to
`docs/recipe_spec.md` in this repository with these changes: no MIE
rewrites and no `recipe_queries:` block (batch shape by build-time
transform), query sha256 instead of MIE file sha256, TogoMCP pinned by
tag. Earlier decisions, for history:

- TogoBridge reads only the generated `bundle.json` (queries inlined, MIE
  file sha256 pinned, entry sha256); it never parses MIE files.
- Binding information (variable, term, `key_regex`) lives in the recipe, not
  in the MIE file. Examples are rewritten in place only when the teaching is
  unchanged (`uniprot/go_label_pin` done: +~60 characters served). Queries
  only recipes need go to the MIE `recipe_queries:` block (MIE v3 §3.7),
  which `get_MIE_file` strips. Served MIE size stays essentially flat.
- The binder (`recipes_lib.bind` / `src/recipes/bind.ts`) replaces the
  items of one `VALUES ?var {}` block; every item must full-match the
  recipe's `input.pattern`. `bif_or` is implemented (2026-12-02, §5.5).
- Checks: `build_recipes.py --check` (offline) and `check_recipes.py`
  (live, every recipe's `test_items`) in TogoMCP's `mie-drift.yml`.
- First recipe: `uniprot_go_terms` (live check: P01308 70 rows, P69905 21).

Draft (kept for history):


```yaml
id: uniprot_go_terms
version: 1
title_ja: UniProt ID から GO 用語を取得
input:
  id_type: uniprot           # must match a confirmed column id_type
  normalize: uppercase
source:
  database: uniprot          # MIE database key
  mie_example: go_label_pin  # MIE v3 example id (after its VALUES rewrite, §5.2)
  mie_version: required      # resolved and logged at run time
endpoint: from_mie           # MIE `endpoint` (or example `endpoint_name`); overridable by settings
bind:
  kind: values               # values | bif_or
  variable: protein          # items replace those of VALUES ?protein { ... }
  term: "<http://purl.uniprot.org/uniprot/{id}>"
batch_size: 200
output:
  key: protein_id
  columns:
    - {name: go_id, type: string}
    - {name: go_label, type: string}
    - {name: go_aspect, type: string}
aggregate: list              # list | numeric_summary | first
compat:
  sparqlist: true            # convertible to a SPARQList document
  tabulae: true              # convertible to a Tabulae layer-1 query
```

Requirements:

- SPARQL text is never stored in the recipe; it is taken from the MIE
  example. MIE v3 examples already carry a stable `id` (`MIE_v3_spec.md`
  §3.3), so `mie_example` is that id.
- **Batch-form examples.** A recipe may reference only an example that
  (a) anchors its input in a `VALUES` block, (b) returns one row per
  input item and output value (no `COUNT`, no `LIMIT`), and (c) still
  passes `check_mie_examples.py` with its own `verified:` block. Several
  current examples do not meet this (table below), so the work in
  仕様書2.1.2 includes rewriting or adding MIE examples. This keeps the
  queries useful to LLM readers and verified by the same checker.
- **Binders.** The recipe names how the item list is injected. Two kinds
  cover the trial set: `values` (replace the items of `VALUES ?var`) and
  `bif_or` (also rewrite the `bif:contains "'a' OR 'b'"` prefilter that
  `chembl/molecule_name_resolve` pairs with its `VALUES`). The binder is
  the only code that edits query text; it is unit-tested in both repos.
- **Round-trip test (TogoMCP side, offline):** rendering a recipe with the
  example's own anchor items must reproduce the example's query text, so
  the example's live `verified:` check also covers the recipe.
- **Live check (TogoMCP side):** each recipe runs once with a small fixed
  item list in `mie-drift.yml` (new script `check_recipes.py`, same
  `net-fail` handling as the existing checkers). This covers REST steps
  too: for `togovar_jp_frequency_clinical`, the check asserts that the
  frequency step returns non-empty frequency fields for a fixed variant
  (e.g. rs671, which has frequencies in 13 REST panels per the MIE). No
  MIE example backs that step, so this check is its only drift signal;
  the 2026-10 TogoVar reload renamed REST fields and left them silently
  empty, which is the failure it must catch.

Fit of current MIE examples (TogoMCP `dev`, 2026-11-26):

| Step | Example | Fits batch form? | Work |
|---|---|---|---|
| compound name → ChEMBL ID | `chembl/molecule_name_resolve` | yes (`VALUES ?brand` + `bif:contains` OR) | none; use binder `bif_or` |
| ChEMBL ID → IC50 vs. target | `chembl/target_activities` | partly: `VALUES ?target`, molecule not anchored, `LIMIT 50` | done 2026-12-02 without changing TogoMCP: `introduce` `VALUES ?molecule`, `drop_limit`, target as a param, statistics in nM only (recipe_spec §2.2) |
| UniProt → GO terms | `uniprot/go_label_pin` | no: subject is a fixed IRI | rewrite with `VALUES ?protein` (same verified result) |
| UniProt → Reactome pathways | `reactome/protein_pathway_list` (TogoMCP v2.36.0; `protein_to_pathways` only counts) | yes: `VALUES ?targetAcc` of typed literals | done 2026-12-03: keyed on `?stId` |
| variant → ClinVar significance | `togovar/clinvar_significance` | no: fixed variant IRI | done 2026-12-02: anchor → `VALUES ?variant`, items as hco local IDs (recipe_spec §2.3) |
| gene → variants | `togovar/gene_variants` | to check (gene-anchored) | rewrite with `VALUES` if needed |
| TogoVar frequencies | none | not in SPARQL | REST step of the TogoVar recipe |

Multi-step recipes: a recipe may list `steps`, each either `sparql` (an
MIE example + binder, as above) or `rest` (a named, fixed REST operation
implemented in TogoBridge, here `togovar_frequency`; no free-form URLs).
Each step's output keys feed the next step's input. Every step belongs to
the same plan, so the confirmation view lists all destinations
(RDF Portal / TogoVar SPARQL and the TogoVar API) before anything is sent.
Only the trial's TogoVar recipe uses this.
- Converters to SPARQList and Tabulae are designed (format mapping in the
  report); implementing them is optional in the trial version.

### 5.3 Recipe set

The four recipes of 仕様書2.1.2: `chembl_ic50_by_target`,
`uniprot_go_terms`, `uniprot_reactome_pathways`,
`togovar_jp_frequency_clinical` (SPARQL step + REST step). Resolution and
conversion (§5.4) are functions, not recipes (仕様書2.1.2). Two more for the
example 4 candidate (§5.7): `insdc_entry` (DDBJ) and `uniprot_function`.
One-page list of every step (recipes, conversions, resolutions,
functions): `docs/recipes.md`, generated from the bundle and
`src/ops/registry.ts` (`npm run docs:recipes`; a test fails when it is stale).

- **`togovar_jp_frequency_clinical`** (implemented 2026-12-02, variant
  list only): input a GRCh38 variant column (`12-111803962-G-A`,
  `chr12:111803962:G>A` and similar, VCF position and alleles). Step 0
  (SPARQL, TogoVar endpoint, `togovar/clinvar_significance`): ClinVar
  germline classification, review status, NCBI Gene and VariationID, as
  lists. Step 1 (REST `togovar_frequency`): allele frequencies of ToMMo,
  GEM-J, JGA-WES, NCBN and gnomAD genomes, as numbers, and dbSNP IDs. Both
  steps get every variant (100 per batch; 0.24 s and 1.0 s). A variant
  with frequencies but no ClinVar record is あり with n = 0. Japanese
  panels (decided 2026-12-07 after DBCLS comment): JGA, ToMMo, BBJ,
  GEM-J, NCBN; not JoGo. Version 2 (2026-12-07) adds BBJ, `jga_snp`
  and the Japanese min/max and gnomAD ratio columns (see §5.4). `ncbn` is
  the whole NCBN panel; its `ncbn.jpn` subset is only a search filter
  (rs671: `ncbn` 0.2079, `ncbn.jpn` ≥ 0.208).
- **`uniprot_reactome_pathways`** (implemented 2026-12-03): input a
  UniProt accession column (canonical; the example also matches its
  isoforms). `reactome/protein_pathway_list` as published fills
  `VALUES ?targetAcc` with the batch (`"P04637"^^xsd:string`). Per protein,
  as lists: the stable pathway ID `reactome_id` (R-HSA-…, from `?stId`; the
  BioPAX `?pathway` IRI changes every release and is not kept) and
  `reactome_pathway`. Only the pathways that hold the protein's reactions
  directly (ROCK2: 11), not their ancestors such as "Signaling Pathways"
  (with ancestors: 31). 50 proteins per batch (23.6 s, 807 rows).
- **`chembl_ic50_by_target`** (implemented 2026-12-02): input a ChEMBL
  molecule ID column (from the table or from `resolve:compound_name`),
  required param `target` (a ChEMBL target ID that the user chooses, e.g.
  found with TogoMCP `search_chembl_target`). Per molecule: n, median and
  quartiles of IC50 in nM, `ic50_nM_n_other_units` (values in other units,
  left out), and the molecule label. 200 molecules per batch (1.4 s against
  EGFR). `summarize(compare={column, recipe})` then counts rows whose own
  IC50 is 10-fold or more from the median (the user's column must be in
  nM), and saves the comparison in the table's manifest (`compare`).
  `export` then adds 文献値との比 (user ÷ median, when both are positive)
  and 10倍以上の差 (はい) to 結果, and a 比較 line with the count to
  処理の来歴; the model gets the count only. A molecule with IC50 records but no values (e.g. "inactive") counts
  as あり with n = 0.

### 5.4 Functions (not recipes)

- **Compound name → ChEMBL ID**: batched SPARQL from
  `chembl/molecule_name_resolve` (exact, case-insensitive match on
  `skos:altLabel`, which holds synonyms and brand names; `rdfs:label`
  holds only the canonical name, gotcha `label_is_canonical_only`).
  Unmatched names are reported as unresolved; no fuzzy matching. Because
  it runs a MIE example, it gets the same example check and drift entry
  as a recipe (仕様書2.1.2).
- **Gene symbol**: TogoID conversion from HGNC approved symbol; for
  misses, map previous and alias symbols to approved symbols, then
  convert again. Ambiguous aliases are reported, not guessed. Do **not**
  use HGNC SPARQL for this: in RDF Portal, `skos:altLabel` mixes previous
  symbols, alias symbols and disease phrases in one untyped predicate,
  and the MIE (`hgnc`) marks it as fuzzy discovery only. **Decision
  (2026-11-26): HGNC REST** (`https://rest.genenames.org`, `Accept:
  application/json`):
  - Only symbols that TogoID did not convert go to HGNC (usually a small
    fraction), as one plan with destination `rest.genenames.org`.
  - Per symbol: `GET /fetch/prev_symbol/{s}`, then `GET
    /fetch/alias_symbol/{s}` if the first finds nothing. `fetch` takes one
    term and returns full records, so this is one request per symbol and
    field; `search` can combine terms but returns only `hgnc_id`, `symbol`
    and `score`, which does not say which input matched.
  - Rate limit: at most 10 requests per second (HGNC's stated limit), on
    top of the fetch layer's per-host concurrency limit.
  - Result classes: one approved symbol (resolved, then TogoID again),
    several (ambiguous: listed for the user, not guessed), none
    (unresolved). A previous-symbol hit wins over an alias hit.
  - Cached per symbol like other fetches. Unit-tested with captured
    responses; one opt-in live test.
- **TogoVar frequencies** (the REST step of `togovar_jp_frequency_clinical`,
  `src/fetch/togovar.ts`): `POST https://grch38.togovar.org/api/search/variant?stat=0`
  with `Accept: application/json` (else 501), one exact `variant`
  clause per item (chromosome, VCF position, reference, alternate) joined
  with `or` (a single item is sent bare: `or` needs two). Checked
  2026-12-02: the deletion `1-17023993-CCA-C` matches as written; 100
  variants take 1.0 s and return one row each. A dataset in a frequency
  *filter* is `{"name": ...}` (a bare string 500s); this step does not
  filter on frequency.
- **Example 3 input forms** (proposal, to settle under 仕様書2.1.1 with
  DBCLS and trial users):
  - *Variant list* (implemented 2026-12-02): GRCh38 `chr-pos-ref-alt`
    goes to `togovar_jp_frequency_clinical` directly; rsIDs first go
    through `resolve:rsid` (batched SPARQL from `togovar/rsid_consequence`,
    200 per batch, 0.27 s for 179), which adds a `grch38_variant` column
    and the most severe consequence. A multi-allelic rsID keeps one row
    per variant (rs334: T>A and T>G); an rsID TogoVar does not know is
    なし. Accept rsID and GRCh38 `chr-pos-ref-alt` only. Other
    notations (HGVS etc.) are reported as unresolved. Variant IRIs follow
    the MIE pattern `hco/{chr}/GRCh38#{pos_vcf}-{ref_vcf}-{alt_vcf}`, so the
    `chr-pos-ref-alt` form must be normalized to VCF positions first
    (indels in particular).
  - *Gene list* (implemented 2026-12-07 as `function:togovar_gene_clinical`,
    `src/ops/registry.ts`, `src/fetch/togovar.ts`; defaults pending the
    monthly meeting): a gene has far too many variants to list (ALDH2
    alone has 27,895 per the MIE `gene_variants` example), so a gene input
    (HGNC ID column; gene symbols go through `resolve:gene_symbol` first)
    adds counts to the table and puts the variants in the export. Per
    gene: the number of variants with ClinVar significance pathogenic or
    likely pathogenic (TogoVar REST, `gene` and `significance` with source
    `clinvar`, as in TogoMCP's `togovar_search_variant`), counted by the
    API (`?stat=1`, `limit: 0`), and those of them with a frequency in a
    Japanese panel or gnomAD genomes, each with its frequencies (revised
    2026-12-22: the frequency condition is a TogoVar API filter; a
    frequency of 0 counts, and variants failing a panel's quality filter
    are kept). Variants with no frequency in any of these panels are
    counted, not fetched: they add nothing to the comparison and were
    most of the rows (BRCA2 5,661 P/LP, 264 with a frequency; the ten
    genes of `examples/gene_list` 14,878 → 1,167 rows, about a minute →
    7 s). One gene per batch, pages of 1,000 with integer offsets. Cap:
    10,000 variants per gene, now a guard only. The API returns rows in
    position order with no other sort, so a cap cuts one end of the gene
    arbitrarily; after 10,000 rows one more row is asked for with the key
    form of `offset`; if there is one, the gene is marked as cut (first
    10,000 in position order) in the table, the summary and the export.
    Narrowing by coordinates was considered and not taken: a range that
    covers the gene returns at least the gene's variants, HGNC gives only
    the cytogenetic band, and no gene reaches the cap.
  - Frequencies (decided 2026-12-07 with DBCLS): whether a difference
    is "large" depends on the purpose and the variant, so TogoBridge sets
    no threshold and makes no "common in Japan" call. Screening for large
    differences is better done in the TogoVar site's Advanced Search; the
    guide and the tool text point there. TogoBridge exports, per variant,
    the material for a researcher's judgment:
    - Japanese panels: JGA (`jga_wes`, `jga_snp`), ToMMo (`tommo`), BBJ
      (`bbj1k`, `bbj2k`), GEM-J (`gem_j_wga`), NCBN (`ncbn`). Not JoGo.
      `bbj1k` / `bbj2k` carry the same numbers as `jga_wgs.jgad000758` /
      `jgad000868` (rs671, 2026-12-07), so the `jga_wgs*` panels are not
      used. Each panel, the number of panels with data, min and max.
      Agreement among panels is not judged by a rule (it cannot be put as
      a ratio).
    - gnomAD genomes overall (`gnomad_genomes`) for now, and the
      Japanese/gnomAD ratios for the Japanese min and max.
  - Output (operation output mode `counts`, with a `total` column): per
    row of the table, `plp_total` (P/LP variants), `plp_n` (of them, with
    a Japanese or gnomAD frequency: the variants fetched),
    `plp_with_jp_af`, `plp_with_gnomad_af` and `plp_capped`; the row count
    is unchanged. A gene with P/LP variants but none with a frequency is
    あり with `plp_n` 0. Per-variant rows go to the
    export's 変異 sheet. The model receives these counts summed over the
    table's genes (summarize), never per gene: a per-gene count would name
    the gene (hard rule 1).
  - The variant-list recipe (§5.3) gets the same panels and columns.
- **ID → ID**: TogoID API, batched, 1:N preserved.

### 5.5 Operations (implemented 2026-12-01)

A plan runs an *operation* (`src/ops/`): a recipe from the bundle, an ID
conversion or a name resolution. They share planning, batching, the
cache, the send log, the join and the export. `plan_fetch(table, column,
step)` takes `recipe:<id>` (or the bare id), `convert:<target kind>`,
`resolve:gene_symbol` or `resolve:compound_name`.

- **Conversions** (`convert:<kind>`, TogoID `POST /convert`, `report=pair`,
  500 IDs per batch): among gene IDs (uniprot, ensembl_gene, hgnc_id,
  ncbigene: every pair converts directly, checked 2026-12-01) and between
  chembl and pubchem_cid. The result is an *expand* join: one row per
  distinct target, so 1:N is kept and the row count can grow; a row
  without a target keeps empty new columns. The new column (e.g.
  `uniprot`) is an identifier of the target kind and can be the `column`
  of a later plan; it may be sent only if the column it came from may be.
- TogoID quirks handled in `src/fetch/togoid.ts`: sources come back in
  TogoID's normal form (`HGNC:3236` for `3236`, upper-case symbols,
  Ensembl without version, `CID2244` for `2244`). A target that does not
  match the target pattern is counted as unmatched and dropped, not
  repaired (ChEMBL → PubChem targets came back as `/2244` until TogoID
  fixed togoid-config#414 on 2026-12-02).
- **Gene symbols** (`resolve:gene_symbol`): step 1 TogoID
  `hgnc_symbol → hgnc`; step 2 HGNC REST for the symbols step 1 did not
  convert (previous symbol, then alias; one symbol per batch; 10 per
  second). HGNC records carry the HGNC ID, so the "TogoID again" round of
  §5.4 is not needed: the output is the HGNC ID (plus the approved symbol
  and how it matched), and `convert:uniprot` etc. on the new `hgnc_id`
  column does the rest. TogoID matches symbols case-insensitively; such
  matches are marked 「大文字小文字の違いを補正」 in the match column
  (a mouse symbol such as `Egfr` would otherwise turn into human EGFR
  silently). Several HGNC records for an alias give status あいまい with
  the candidates listed in the export, never a guess.
- **Compound names** (`resolve:compound_name`, implemented 2026-12-02):
  a bundle entry with `use: resolve` (`recipes/compound_name.yaml`), so it
  is built from the pinned TogoMCP example `chembl/molecule_name_resolve`
  and gets the same build check, live check and weekly drift entry as a
  recipe. The binder `bif_or` fills both the example's `VALUES ?brand`
  block and its `bif:contains "'a' OR 'b'"` prefilter with the batch,
  lower-cased (`normalize: lowercase`; the example compares
  `LCASE(STR(?alt))` with `?brand`), and the key `?brand` maps back to
  every spelling in the table. 50 names per batch (0.3 s, 2026-12-02).
  Names must be ASCII letters, digits, space and `- + , . ( ) [ ]` with at
  least two letters: an apostrophe breaks the text query (Virtuoso
  error), and a digits-only name made the text index scan for 8 s; other
  names get 形式不一致 and are never sent. A name usually matches more than
  one ChEMBL entry (parent and salt, or an extra UnknownSubstance entry:
  about two per name for 50 kinase inhibitors), so the output is an
  expand join like a conversion: new columns `chembl_id`, `chembl_name`,
  `chembl_type`, one row per match, nothing picked. `chembl_id` can be
  the source of `convert:pubchem_cid` or a later ChEMBL recipe.

### 5.6 Skill version (TogoBridge Lite, decided 2026-12-14)

A no-extension way to try example 1: `skill/togobridge-lite/SKILL.md`, a
Claude skill that drives TogoMCP's public tools (`get_MIE_file`,
`run_sparql`, `search_chembl_target`) and does all table work in Claude's
code execution. Trial users get it first; the extension follows.

- **Scope**: example 1 only (compound names → ChEMBL IDs → IC50 against
  one target → 10-fold comparison → workbook), DBCLS (山本さん,
  2026-12-14). Examples 2 and 3 need TogoID, HGNC REST and TogoVar REST
  steps that the skill cannot run the extension's way.
- **Distribution** (山本さん, 2026-12-14, option 2): `togobridge-lite.skill`
  (a zip of the skill folder, `npm run pack:skill`) attached to each GitHub
  Release of this repository next to the `.mcpb`; the user adds it in
  Claude's skill settings. Serving it from TogoMCP would make TogoMCP
  depend on TogoBridge, against §5.1, so TogoMCP is still not modified.
- **Queries**: the same two MIE examples as the extension
  (`chembl/molecule_name_resolve`, `chembl/target_activities`) with the
  same edits as the recipes, described in words in the skill; no SPARQL
  text in the skill (hard rules 5, 6). The skill reads the examples from
  the live `get_MIE_file`, not from the pinned tag.
- **Drift**: `scripts/check-skill.mjs` checks, against the public TogoMCP
  server, that the three tools and both example ids exist; it runs in the
  weekly drift workflow. `tests/skill.test.ts` keeps the skill, the
  recipes and the check naming the same examples and tools.
- **What it does not keep** (said to the user at the start, and to be
  stated in the report, 仕様書2.4):
  - Confidentiality: the uploaded table is in Anthropic's code-execution
    environment, not on the user's computer. For sample or published data
    only; unpublished measurements → the extension. The skill tells the
    model to read the table only in code and to print column names and
    counts, never measurements (the names to be sent are shown, as in
    the send view).
  - Scale: about 20 distinct names. Public results reach the code through
    the model (`run_sparql` text copied verbatim into the sandbox and
    re-counted), which costs context and can fail on large results.
  - Confirmation: by asking in the chat before each `run_sparql`, not by
    an app-only tool (hard rule 4 cannot be enforced in a skill).
  - Persistence: the workbook is the only state; nothing survives the
    chat.
- **Checked** in Claude with the TogoMCP connector and code execution
  (2026-12-14, `examples/compound_screening`, internal codes not sent):
  the same ChEMBL IDs, medians and comparison (18 of 19 rows) as the
  extension; the 504 IC50 rows reached the code intact. Guide for trial
  users: `docs/skill_guide.md`.

### 5.7 BLAST hit tables (example 4, candidate; implemented 2026-12-16)

Plan and the endpoint checks behind it:
`internal_docs/plan-2026-12-16-blast-example.md` (§7 there: what changed
on review). Example files: `examples/blast_hits/` (two real Web BLAST
downloads, blastn against `core_nt` and blastp against `nr_cluster_seq`).

- **Reading** (`src/table/blast.ts`): column names from the `# Fields:`
  line, however many columns the user chose; several query blocks per file
  (the query is added as a column `query` when the fields lack one); the
  `# N hits found` lines are a checksum, and `open_table` says when the
  rows read fall short (a truncated download). A headerless `-outfmt 6`
  file is not recognized (it has no field names).
- **Roles from field labels, not values** (`src/table/open.ts`): `subject
  acc.ver` is the identifier, of kind `nucleotide_accession` or
  `protein_accession` by program (blastn/tblastn/tblastx: nucleotide;
  blastp/blastx: protein); `query acc.ver` is an identifier **excluded by
  default** (`excluded_reason`): on a search with an unpublished sequence
  it is a local name, and no recipe needs it. The column view shows the
  reason and lets the user include it; the `excluded_columns` setting
  still always wins. The alignment numbers are measurements.
- **Forms** (`src/table/idkind.ts`): one ordered, local table of
  accession forms (PDB chain, RefSeq protein/nucleotide, INSDC protein in
  both forms, UniProt, INSDC nucleotide with and without version), first
  match wins. Nothing is sent to decide a form. Used for the reasons in
  the export and, as counts only, for the values a plan does not send
  (`rejected_by_kind`, e.g. "RefSeq 塩基配列 1").
- **4A, nucleotide hits**: recipe `insdc_entry` (TogoMCP
  `ddbj/entry_by_accession` as published): organism and definition line,
  verbatim, for versioned INSDC accessions; 25 per batch. RefSeq
  nucleotide records (`NC_…`, the self-hit of a RefSeq query) are not
  INSDC entries and are not sent. Not available from an MIE example as
  published, so not offered: sequence length (`sequence_metadata` is a
  GROUP BY), scientific name and rank (`xdb_taxonomy` is fixed to the PHG
  division), BioProject/BioSample and PubMed (no example). They wait for
  an example (recipe_spec §3). Country and year are not parsed out of the
  definition line (wrong, silently, on strains that do not follow the
  naming convention).
- **4B, protein hits**: `convert:uniprot` from a `protein_accession`
  column runs two TogoID routes, each taking only items of its own form
  (`TogoidStep.pattern`): `refseq_protein` (NP_, YP_, WP_…) and `insdc_cds`
  (three letters + five digits). INSDC proteins with seven digits have no
  TogoID route and PDB chains are not routed (dropping the chain gives
  another chain's protein: `8YO3` → P07065, while the hit `8YO3_C` is the
  query itself, P09176); both are reported as 形式不一致 with that reason.
  Then `uniprot_go_terms`, `uniprot_function` (TogoMCP
  `uniprot/function_text`, reviewed entries only) and `convert:pdb`
  (TogoID `uniprot` → `pdb`, 1:N rows).
- **What the model sees**: counts by form and by route ("形式ごとの結果あり:
  RefSeq タンパク質 30/42件、INSDC タンパク質 1/41件"); never an
  accession. The export's 未解決 sheet has a 理由 for every value.
- **What still leaves the machine**: the subject accessions of the forms
  that have a route, after confirmation. The hit list can reveal what the
  query was even though the query sequence never leaves (user guide).

## 6. Sending data: plans, confirmation and the send log

### 6.1 Plan

A plan records: id, created_at, step (resolve / convert / recipe),
recipe id + version, MIE version, destination URL(s), source table and
column, distinct items (stored locally), batch layout, rendered query
template, state (`planned` → `approved` → `running` → `done` /
`partial` / `failed`). Plans persist in the snapshot.

Implemented in `src/plan/plan.ts` (2026-12-01). States in use: `planned`
→ `running` → `done` / `partial` / `failed`, or `planned` → `discarded`
(approval is the view's `run_plan` call and is recorded as `approved_at`).
A plan is one JSON file `${WORKSPACE}/plans/<id>.json`, written by temp
file + rename. It records the operation (§5.5: kind, id, version,
sha256), the TogoMCP ref (recipes), the parameters, and per step the
endpoint, the form (`query_sha256` and the query with parameters bound,
or the TogoID route), the batch size and the cache key of its results;
then the source table and column, counts (distinct values, items to send,
values rejected by the input pattern, batches of the first step) and
`items_sha256`.

- The item list (and the rejected values) is in the file only while the
  plan is `planned`; running or discarding removes it (§6.6). A retry of a
  `partial` / `failed` plan derives the items again from the table (tables
  are immutable once ingested) and refuses if `items_sha256` differs.
- `run_plan` sends to the endpoints recorded in the plan, not ones
  recomputed from current settings, and refuses if the operation's sha256
  changed since planning. The destination must still be in
  `allowed_endpoints` at run time.
- A per-plan run lock (`<id>.json.lock`, exclusive create) keeps two
  processes or two clicks from running one plan twice; discarding takes
  the same lock. The running process touches the lock every 30 s and on
  every batch; a lock not touched for 3 min is stale.
- Runs go on in the background (2026-12-04). `run_plan` and
  `plan_fetch(execute=true)` wait for the run at most 20 s, then return
  the plan as `running` while the process that started it carries on.
  Claude Desktop stops waiting for a tool call before a long run ends: in
  the first trial, a 2,000-gene Reactome step (7 min 49 s) showed
  「送信できませんでした」 in the view, although the server finished and
  stored everything. While a plan runs, its file holds `progress`
  (batches answered, written at most every 2 s). Every view of the plan
  polls `get_plan` every 3 s and shows the progress; only the view where
  the user pressed 送信する gives the model the `get_plan_status` text
  when the run ends (`updateModelContext`; it reaches the model at its
  next turn, it does not start one). The `running` text asks the model to
  wait for the user and not to poll: in a chat with a shell tool, the
  model ran `sleep 45` / `sleep 240` / `sleep 180` between status calls
  (2026-12-04), and every `get_plan_status` opens a view. Views opened by
  `get_plan_status` (`structuredContent.view: "status"`) show only the
  state and counts while the plan is running or done. A plan left `running`
  with a missing or stale lock (Claude Desktop quit) is turned into
  `partial` with a note on the next read (`reconcilePlan`: `get_plan`,
  `get_plan_status`, `list_work`, a new run); the send log gets a `run`
  `end` entry with `interrupted: true`. Steps that finished before the
  stop are cached; the rest is sent again. The 10-minute run deadline
  stays.
- Results stay in `_fetch_cache` (§8); each step's `cache_key` and
  `endpoint` locate them for the join (§9).
- A step after the first is a fallback: it gets only the items for which
  earlier steps returned no rows (gene symbols: TogoID, then HGNC REST).
  The view lists every item and says that the second step sends only the
  ones the first did not convert.
- A recipe with several steps (`togovar_jp_frequency_clinical`) sends
  every item to every step (`step_mode: all`); the view lists both
  destinations and counts the batches of both.

### 6.2 Confirmation with MCP Apps (decided 2026-11-27)

The spike (`docs/spike-mcp-apps.md`, macOS) passed: an MCPB server's view
renders inline in Claude Desktop; tools with `visibility: ["app"]` are
hidden from the model; data the view fetches through them did not reach
the model, and Claude Desktop refuses chat calls to a local connector's
widget tools. No display-permission prompt appeared, and no `ui.domain`
or CSP entry was needed. Windows 11 (0.0.11–0.0.13, 2026-12-09/10): the
column view renders and confirms in Claude Desktop, and the send view
confirms and follows background runs (`examples/deg_list`, and
`examples/gene_list` as a Shift_JIS CSV saved by Excel: two plans, the
TogoVar one 42 s). Reading a table offline cannot be shown in Claude
Desktop (Claude itself needs the network); `tests/offline.test.ts` opens
an XLSX and a Shift_JIS CSV with every connection blocked, and the
bundle smoke test opens an XLSX on all three CI systems.

- `plan_fetch` carries `_meta.ui.resourceUri` pointing at a **versioned**
  view URI, `ui://togobridge/confirm-<package version>.html`. Claude
  Desktop caches a view by URI, so an unversioned URI keeps serving the
  old HTML after an update (spike run 4).
- The view loads the plan through an app-only tool and shows destination,
  count, the full item list, and the query. `run_plan` has
  `_meta.ui.visibility: ["app"]`, so only the view can call it.
- **State lives on disk and is read on every call.** Claude Desktop runs
  more than one server process for the same extension, and the view's
  calls can reach a different process than the one that made the plan
  (spike runs 1 and 4). No in-memory cache of plans, tables or settings
  may be trusted across calls (§6.5).
- The guarantee that the model cannot call app-only tools rests on host
  policy for local connectors; recheck it with each Claude Desktop
  version used in the trial and record it in the report (仕様書2.4).
- Library: `@modelcontextprotocol/ext-apps` **1.7.5** (`registerAppTool()`,
  `registerAppResource()`); 2.x needs MCP SDK v2 and zod 4. The view is one
  self-contained HTML file built by `scripts/build-ui.mjs`.

### 6.3 Fallback: separate tools + Claude Desktop approval

If the spike fails: `plan_fetch` returns the plan ID and writes the full
list to `${WORKSPACE}/plans/<id>.xlsx` for the user to open; `run_plan`
becomes a model-visible tool whose description states that it sends data
and must be approved. The user guide tells users not to choose 常に許可
for `run_plan` (仕様書2.2（８）).

### 6.4 Send log

Append-only JSONL in the workspace and a 送信記録 sheet in every export:
timestamp, plan id, destination, query (template + batch index), number
and list of items, recipe id/version, MIE version, HTTP status, row
counts. The text of every model-visible tool result is logged too
(仕様書2.2（８）「LLMに返した要約の内容も記録すること」).

Implemented in `src/plan/sendlog.ts`: `${WORKSPACE}/sendlog/sendlog.jsonl`,
one record per `appendFile` call. Record types: `plan` (created,
discarded), `run` (start with the query template; end with state and
counts), `batch` (items, HTTP status, attempts, rows; `sent: false` when
skipped or refused before connecting), `cache_hit` (items answered from
the cache, `sent: false`) and `model_text`. Model-visible tools return
through `respond()` (`src/tools/result.ts`), which logs the text; the
text that `run_plan` / `discard_plan` return is logged the same way,
because the view passes it to the model context.

### 6.5 Several server processes (new, from the spike)

Two processes may serve one workspace at the same time. Consequences:

- Plans, manifests and the send log are files; each call reads them.
  Writes are atomic (temp file + rename); the send log is append-only.
- DuckDB: `src/db/store.ts`. Each call loads the latest snapshot into a
  fresh in-memory database. A mutating call (`withWrite`) takes the
  workspace lock (`LOCK`, exclusive create; stale after 60 s), loads the
  current generation, applies the change, exports a **new generation
  directory** (`gen-NNNNNN/`) and switches `CURRENT` to it by atomic
  rename; three generations are kept. Generations are never overwritten,
  so DuckDB-WASM never reopens a path it read before, and readers
  (`withRead`, no lock) never see a half-written snapshot. Hold the lock
  for local work only: fetch from the network first, then store.
- Two-process test (2026-11-27, Linux VM, `scripts/multiproc/`):
  | Design | Writes (2 processes) | Kept | Note |
  |---|---|---|---|
  | prototype (`duck.ts`: in-memory + snapshot swap) | 20 + 20 | 20 | the second process crashed (`ENOTEMPTY` while swapping the snapshot dir) |
  | `store.ts` | 20 + 20, 30 + 30, 50 + 50 | all | median 29 to 35 ms per write; max 1 to 3 s (WASM start-up, lock waits) |

  Cost at the size target (5,000-row table, 5,000-row resolution table,
  20,000-row 1:N enrichment): read 60 ms, small write 73 ms, write with a
  20,000-row join 125 ms (medians); first call about 1.1 s (WASM init).
  macOS (2026-11-27, Node 22.14, 30 + 30 writes): same outcome. The
  prototype design kept 30 of 60 (second process crashed with
  `ENOTEMPTY`); `store.ts` kept 60 of 60, median 27 ms per write. To repeat
  on Windows 11 (rename semantics differ: retried on EPERM/EBUSY).
  Since 0.0.11 the test suite, two-process tests included, runs on the
  `windows-latest` CI runner; it found that Windows cannot delete files
  DuckDB-WASM left open, nor replace a file a reader has open
  (`releaseFiles`, `replaceFile`; CHANGELOG 0.0.11). The two-process
  script is not repeated on a real Windows 11 machine (decided
  2026-12-10); there, background runs with the send view polling the plan
  worked (examples 2 and 3).
- All tools use `withRead` / `withWrite`; the prototype's `duck.ts` and
  its tests were removed on 2026-12-01 (`scripts/multiproc/` now runs the
  `store` design only).

### 6.6 Paths TogoBridge cannot control (user guide, 仕様書2.3.3)

Besides chat input and other extensions opening the original file
(仕様書2.2（８）), the spike showed two more: an agent with shell or file
access can read the workspace (plans, snapshot, exports), and computer use
can read the view from a screenshot. The user guide asks users to run
TogoBridge in chats without computer use or connected folders; plans
keep item lists on disk only until they are executed or discarded.

The Claude Desktop check of example 4 (2026-12-16) showed both in one
chat: Claude read the BLAST file and an export with another tool, named
the query (a column excluded by default) and hit accessions in its
answer, and passed the accessions to TogoMCP. TogoBridge cannot stop
this; it lowers the chance. The server's `instructions` (initialize) and
the `open_table` and `export` results ask the model not to read table
files with other tools, and to tell the user and ask before passing
table values to another tool (`src/tools/messages.ts`).

## 7. Settings (`manifest.json` `user_config`)

| Key | Type | Default | Meaning |
|---|---|---|---|
| `workspace_dir` | directory | `~/TogoBridge` | state, cache, logs, exports |
| `confirm_before_send` | boolean | true | require confirmation for every plan |
| `allowed_endpoints` | string | RDF Portal, TogoVar (SPARQL and API), TogoID, HGNC REST | comma-separated destinations a plan may use |
| `excluded_columns` | string | empty | comma-separated column names never sent |
| `endpoint_overrides` | string | empty | `database=url` pairs (TogoPackage etc., 仕様書2.2（７）); keys `togoid` and `hgnc` replace the TogoID convert URL and the HGNC REST `fetch` base |

`user_config` types are `string`, `number`, `boolean`, `directory` and
`file`; `multiple` applies only to `directory` and `file`, so list-valued
settings are comma-separated strings parsed in `src/settings.ts`.

Manifest version: `"0.3"`. The CLI (`@anthropic-ai/mcpb` 2.1.2, the
current release) also ships a `0.4` schema, but 0.4 only adds the `uv`
server type for Python and is marked experimental; MANIFEST.md still
names 0.3 as current. Set `compatibility.platforms` to
`["darwin", "win32"]` and `compatibility.claude_desktop` to the version
used in the MCP Apps spike.

## 8. Fetch layer

- POST for SPARQL; `Accept: application/sparql-results+json`.
- Batch size from the recipe; global concurrency limit (default 2 per
  host); exponential backoff on 429/5xx; per-batch timeout.
- Cache per (recipe id+version, endpoint, item) in DuckDB; cache hits are
  logged as such and not re-sent.
- On timeout: keep completed batches, mark the plan `partial`, list
  pending items in the view and the export.

Implemented in `src/fetch/` (2026-12-01):

- `http.ts` (`HttpClient`): the only HTTP client. A destination must be in
  `allowed_endpoints` (exact host or a subdomain) and use HTTPS; plain
  HTTP is accepted only for loopback hosts. URLs with credentials are
  refused, and redirects are not followed (a redirect could leave the
  allowed hosts). Per-host concurrency (default 2) and an optional
  minimum interval between request starts (HGNC REST: 100 ms). Retries on
  429, 500, 502, 503, 504 and network errors (default 4 retries,
  exponential backoff with jitter, `Retry-After` honoured up to 30 s);
  other 4xx and timeouts are not retried.
- `cache.ts`: table `_fetch_cache` in the store (internal tables start with `_`, which ingested table names never do), one row per (cache key,
  endpoint, item) with the item's result rows as JSON. The cache key is
  recipe id + version + `query_sha256` + parameter values, so a rebuilt
  query never reuses old rows. Items with no rows are cached too.
- `sparql.ts` (`runSparqlStep`): distinct items → `partitionItems()`
  (rejected items are never sent) → cache lookup (`withRead`) → batches of
  `batch_size` with bounded concurrency → one `withWrite` for the new
  cache rows after all network work. Each batch is reported to `onBatch`
  as it finishes (the plan executor writes the send log from it). A
  wall-clock `deadlineMs` caps the step: batches not started by then are
  `skipped`, and the remaining time caps each batch's timeout. The step
  is `done` (nothing pending), `partial` (some resolved, some pending) or
  `failed` (nothing resolved). Rows are mapped back to items with the
  recipe's `key_regex`; rows that match no item of their batch are
  counted and dropped.
- Size failures (2026-12-16, `batch.ts`): a batch that fails with a
  redirect (RDF Portal has answered an oversized request with a 302 to its
  502 error page; redirects are never followed or retried), 413, 414, or a
  502 left after the retries is sent again in two halves, down to 5 items
  and at most three times in a row; the failed batch is in the send log
  with the halves it became (`split_into`). 500, 503, 504 and timeouts are
  not split. Nothing is ever reported as "no data" because of a failed
  request: its items stay 未取得.

## 9. Join and audit

- Port per-key aggregation (`numeric_summary`: n, median, q25, q75;
  `list`: n_unique, sorted values) and 1:N-preserving LEFT JOIN from the
  prototype's `record_enrichment` / `record_conversion`, without the CSV
  input path.
- Audit (port `audit.ts`, `summarize.ts`): resolution rate per step,
  support count (n) per key with a low-support threshold, summary
  statistics, Tukey outliers; example-1 specific check: fold difference
  between the user's and the literature IC50, flagged at ≥10×.
- Zero-row results for a whole batch are flagged as possible silent
  failure, not reported as "no data".

Implemented (2026-12-01):

- Result table (`src/join/join.ts`): built inside each `withRead` call as
  the temp table `_result` and never stored. It is the user's table (same
  rows, same order) LEFT JOINed with one aggregate row per distinct value
  of each plan's source column. The latest executed plan per (recipe,
  column, parameters) is joined; a plan whose recipe version changed is
  skipped and reported. Each plan adds `<recipe>_n`, the recipe's output
  columns and `<recipe>_status`: あり (results), なし (sent, no rows),
  未取得 (pending), 形式不一致 (rejected by the input pattern, never sent),
  空欄 (missing); conversions add あいまい (several candidates, none
  chosen). Clashing names get a numeric suffix. Plans are applied in
  creation order, so a plan on a column that a conversion added joins
  after that conversion; conversions expand rows (1:N), recipes do not.
- Aggregation (`src/join/aggregate.ts`), in TypeScript: `list` keeps
  output columns aligned (distinct tuples, sorted; values joined with
  `; `); `numeric_summary` gives n, median, q25, q75 (as `quantile_cont`)
  of the first output column and distinct lists of the others (units);
  `first` takes the first row. Transforms `local_name`, `obo_curie`.
- `summarize`: per measurement column the numeric / non-numeric / missing
  counts, median and quartiles (only with ≥5 values), and the number of
  Tukey outliers; no min or max (each is one measured value). Per plan the
  rows and distinct values by status and the rate, low-support items
  (`numeric_summary`, n below `low_support_threshold`, default 5), batches
  with zero rows, unmatched rows and pending items. With `compare`
  (example 1), rows where the user's value and the literature median differ
  ≥10× (units assumed equal; stated in the text). The text fills a byte
  budget in priority order and says what it left out.
- `export` (`src/export/export.ts`): xlsx with 結果 (measurement columns as
  numbers), 未解決 (per plan, each distinct value without results, with
  status and row count), 送信記録 (send-log records of the table's plans;
  long item lists are split over rows to stay under Excel's cell limit)
  and 処理の来歴 (source file, column roles, and per plan recipe id /
  version / sha256, TogoMCP ref, query sha256, endpoint, parameters,
  state and counts); csv is 結果 only, UTF-8 with BOM. The model gets the
  path and sheet sizes.
- The 1:N-preserving join (prototype `record_conversion`) is the expand
  mode of §5.5.

## 10. Port map from TogoBench v0.1.0

| Prototype | Destination | Action |
|---|---|---|
| `src/duck.ts` | `src/db/duck.ts` | port as is; rename env vars `TOGOBENCH_*` → `TOGOBRIDGE_*`, snapshot dir name |
| `src/workspace.ts` | `src/workspace.ts` | port; new subdirs `plans/`, `sendlog/`, `recipes/`, `exports/` |
| `src/manifest.ts` | `src/table/manifest.ts` | port; add `id_type`, `confirmed`, drop sample values for measurements |
| `src/tools/probe.ts` | `src/table/probe.ts` | port and extend (§4.2) |
| `src/tools/ingest.ts` | `src/table/ingest.ts` | port CSV path; replace XLSX path |
| `src/adapters.ts` | `src/table/` | port only the parts used by ingest |
| `src/audit.ts`, `src/tools/summarize.ts` | `src/audit/` | port; output reduced to counts for the model |
| `src/metrics.ts` | `src/plan/sendlog.ts` | reuse the append-only JSONL pattern |
| aggregation/JOIN in `record_enrichment.ts`, `record_conversion.ts` | `src/join/` | extract the SQL; drop CSV-body parameters |
| `manifest.json`, `.mcpbignore`, `package.json` scripts, CI workflows | same | port; rename, add `user_config` (§7) |
| `examples/compound_screening`, `examples/deg_list` | `examples/` | port; add `variant_list` |
| tests for the above | `tests/` | port; replace captured TogoMCP responses with captured HTTP fixtures |
| `sparql.ts`, `sparql_validator.ts`, `enrich*.ts`, `mie.ts`, `record_mie.ts`, `togomcp.ts`, `resolve.ts`, `convert.ts`, `record_resolution.ts` | none | do not port |

## 11. Milestones (aligned with the proposal schedule)

| When | Work |
|---|---|
| Dec wk 1 | repository skeleton and port (§10); MCP Apps spike (§6.2); XLSX reader choice |
| Dec | recipe format and loader; first recipe (`uniprot_go_terms`) end to end; TogoMCP-side example check and drift entry |
| Jan | fetch layer, plans, confirmation view, send log; resolution functions; remaining recipes. ~~Trial skill in TogoMCP~~: dropped, TogoMCP is not modified (§5.1, 2026-11-27) |
| Feb | export; audit; macOS/Windows 11 install checks; context and time measurements (100 to 5,000 rows); user guide |
| Dec–Jan | skill version for example 1 (§5.6); trial users get it first, from January |
| Mar | trial users' feedback (moved earlier where possible); report; delivery 2027-03-19 |

## 12. Open questions

1. ~~Repository owner~~: resolved, `dbcls/togobridge` (created as `arkinjo/togobridge`, transferred 2026-11-27).
2. ~~Recipe index hosting~~: resolved, `recipes/bundle.json` built in this repository and shipped in the `.mcpb` (§5.1).
3. ~~Stable IDs on MIE SPARQL examples~~: resolved, MIE v3 examples have `id`.
4. ~~HGNC alias source~~: resolved, HGNC REST (§5.4). ~~Compound names~~: resolved, `chembl/molecule_name_resolve`.
5. Not open, to record: TogoVar frequencies are REST-only (MIE `togovar` gotcha `no_frequencies`), so the frequency step of `togovar_jp_frequency_clinical` cannot reference an MIE SPARQL example as 仕様書2.1.2 words it. Table 2 does not fix the retrieval method, and 仕様書2.1.1 makes databases and recipes subject to confirmation with DBCLS. Actions: (a) confirm at the first monthly meeting under 仕様書2.1.1 and keep it in the minutes (the basis at 検収); (b) state the reason in the report's design decisions (仕様書2.4); (c) cover the REST step in `check_recipes.py` (§5.2). The procurement specification itself is final.
6. Example 3 input forms (仕様書2.1.1): proposal in §5.4 (variant notations; fixed P/LP summary for gene lists). Confirm with DBCLS and trial users, then fix the frequency threshold and per-gene cap.
7. ~~MCPB `manifest_version`~~: resolved, 0.3 (§7). ~~MCP Apps from an MCPB server~~: resolved on macOS, works (§6.2); Windows 11: works, column and send views (0.0.11–0.0.13, 2026-12-09/10).
8. ~~Multi-process DuckDB~~: resolved, `src/db/store.ts` (§6.5); checked on Linux and macOS; Windows on the CI runner since 0.0.11; not repeated by hand on a real machine (§6.5).
