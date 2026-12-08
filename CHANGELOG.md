# Changelog

## [Unreleased]

## [0.0.10] - 2026-12-08

### Fixed
- `open_table` failed on Windows for every file ("区切り文字や引用符の
  不整合"): DuckDB-WASM's Node runtime looks files up with fast-glob, which
  reads `\` as an escape, so Windows paths matched nothing. The same
  happened on any OS when a path contained `( [ {`. Paths now reach DuckDB
  with `/` separators and glob syntax escaped (`globSafePath` in
  `src/db/store.ts`), and snapshots are loaded by running `schema.sql` and
  `load.sql` directly (IMPORT DATABASE cannot take such paths). Snapshots
  from 0.0.9 still load.
- `open_table` reported every failure as a delimiter or quote problem; it
  now says so only for CSV parse errors.
- DuckDB-WASM writes some errors with `console.log`, which would corrupt
  the stdio channel; `console.log` now goes to stderr.

## [0.0.9] - 2026-12-08

### Fixed
- The server reported version 0.0.1 to the host; it now reports the
  package version.

### Added
- Examples `examples/variant_list/` (rsIDs with case–control counts) and
  `examples/gene_list/` (DEG list by gene symbol), with prompts and live
  results for the Claude Desktop check.
- Gene list for example 3: `function:togovar_gene_clinical` (HGNC ID →
  ClinVar P/LP variants of the gene from TogoVar, up to 10,000 per gene,
  marked when cut). Counts per gene in the table (`plp_n`,
  `plp_with_jp_af`, `plp_with_gnomad_af`, `plp_capped`), every variant with
  its frequencies in the export's 変異 sheet, totals in `summarize`.
- `togovar_jp_frequency_clinical` version 2: BBJ (`bbj1k`, `bbj2k`) and
  `jga_snp` frequencies, and per variant the number of Japanese panels with
  a frequency, their min and max, and the ratios to gnomAD genomes. No
  threshold and no "common in Japan" call (specs §5.4, after DBCLS
  comments); the guide points to TogoVar's Advanced Search for screening.
- Recipes (`docs/recipe_spec.md`): `recipes/*.yaml` reference TogoMCP's
  published MIE examples by id; `scripts/build-recipes.mjs` builds
  `recipes/bundle.json` from a pinned TogoMCP tag, turning an example into a
  batch query at build time (TogoMCP is never modified). Run-time binder
  (`src/recipes/bind.ts`), live check, weekly drift workflow. First recipe:
  `uniprot_go_terms`.
- `open_table`: reads .csv, .tsv and .xlsx (Shift_JIS CSV converted),
  classifies each column deterministically (identifier, name, measurement,
  categorical; column-name hints, censored values such as `<10`,
  integer IDs only with a name hint) and opens the column view. The model
  receives column names, roles, counts and ratios only.
- Column view (MCP Apps, versioned URI) with app-only `get_columns` and
  `set_column_roles`; only confirmed identifier and name columns that are
  not excluded can ever be sent.
- `src/db/store.ts`: multi-process-safe snapshots (lock + generations);
  `list_work` now shows whether roles are confirmed.
- Repository skeleton: build, test, MCPB packaging and CI, ported from the
  TogoBench prototype v0.1.0 (DuckDB-WASM with snapshot persistence,
  workspace layout, CSV ingest, column-role probe, audit and summary
  helpers, example data). Ported modules are not yet exposed as tools.
- Settings from `user_config` (`src/settings.ts`), the size-capped
  model-result helper (`src/tools/result.ts`) and the `list_work` tool.
