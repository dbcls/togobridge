# Changelog

## [Unreleased]

## [0.0.14] - 2026-12-14

### Added
- Skill version of example 1, TogoBridge Lite (`skill/togobridge-lite`,
  specs §5.6): compound names → ChEMBL IDs → IC50 against a target →
  10-fold comparison → workbook, with TogoMCP's tools and Claude's code
  execution, no extension needed. Built as `togobridge-lite.skill` and
  attached to each release. For sample or published data only: the table
  goes to Anthropic's code-execution environment.
- `docs/skill_guide.md`: a one-page Japanese guide for trial users of the
  skill version (draft: settings menu labels and the feedback contact to
  fill in).
- The weekly drift job also checks that the TogoMCP tools and MIE examples
  the skill names still exist (`scripts/check-skill.mjs`).

### Changed
- The release `.mcpb` and README carry the new short description
  (「公共の生命科学データベース」).

## [0.0.13] - 2026-12-10

### Fixed
- `list_work` failed with 「返答が大きすぎる」 in a workspace with many
  tables or plans (33 plans here): it capped the number of lines, not their
  bytes, and went over the 2048-byte cap on model text. The table and plan
  lists are now fitted to a byte budget (newest plans first), with
  「（ほか N件）」 for the rest. Also asking for the version failed this way.

## [0.0.12] - 2026-12-10

### Added
- The version is shown where a user can see it: `list_work` starts with
  `TogoBridge <version>` (ask Claude 「TogoBridge のバージョンは？」), and the
  startup line in the log carries `version=`. Claude Desktop does not show
  the installed version of an extension; a Windows check had run an old
  build without anyone noticing.
- `docs/windows_check.md`: step 1-7 checks the version; logs are found with
  「ログを表示」 in Claude Desktop's developer settings.

## [0.0.11] - 2026-12-09

### Fixed
- Windows: after a few operations every write failed (`ENOTEMPTY` /
  `EPERM`). DuckDB-WASM's Node runtime leaves the handles of imported
  files open, and Windows cannot delete open files, so removing old
  snapshot generations failed and took the write with it. Leftover
  handles are now closed after every store call, and removing old
  generations is best effort.
- Windows: replacing a plan, a column manifest or the store's `CURRENT`
  file failed while another reader had it open (the send view polls the
  plan during a run). Retried for up to about 3 s (`replaceFile` in
  `src/workspace.ts`).
- Concurrent tool calls in one server process crashed inside DuckDB-WASM
  ("table index is out of bounds"). Store calls now run one at a time
  within a process, and the DuckDB instance is created once.

### Changed
- CI runs on Linux, macOS and Windows. The smoke test opens a table twice
  from the unpacked bundle, under a folder named like a OneDrive folder
  with brackets.
- npm scripts call `mcpb` by name (Windows `cmd.exe` cannot run
  `node_modules/.bin/mcpb`). `.gitattributes`: LF on checkout.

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
