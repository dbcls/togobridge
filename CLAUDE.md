# TogoBridge: Claude Code Project Guide

Read this before making any non-trivial change. The canonical
specification is `docs/specs.md`; the Japanese procurement
specification (仕様書「LLM活用 実験データ統合解析ツール（TogoBridge）試行版開発」)
is the contract this repository delivers against. Where the two disagree,
the procurement specification wins and `docs/specs.md` must be fixed.

## Mission

Wet-lab researchers who cannot use a terminal or Python want to join their
own Excel/CSV tables (compound screens, DEG lists, variant lists) with
public data in RDF Portal. TogoMCP handles one-shot questions well but
breaks on the researcher's own table: scale (the table enters the LLM
context), determinism (joins and statistics done by the LLM), silent
failures (SPARQL that returns wrong results without error), confidentiality
(unpublished measurements enter the LLM context) and persistence (state is
lost when the chat closes).

TogoBridge is a local MCP server, distributed as an MCPB bundle for Claude
Desktop, that reads the table on the researcher's machine, fetches public
attributes itself, joins them in DuckDB, and returns only a short summary
to the model. It complements TogoMCP; it does not replace it.

## Lineage

TogoBridge reuses selected modules from the TogoBench prototype
(`arkinjo/togobench`, v0.1.0, MIT, May 2026). The prototype is archived and
is not developed further. Ported files keep a header line
`Ported from togobench v0.1.0 (MIT): <original path>`, and the prototype's
MIT notice is kept in `third_party/`. Do not copy anything else from the
prototype without recording it the same way.

The prototype's central design is deliberately reversed here:

| | TogoBench v0.1.0 | TogoBridge |
|---|---|---|
| Who talks to public endpoints | Claude, via TogoMCP | TogoBridge itself (HTTPS) |
| How results reach DuckDB | Claude pastes CSV into `record_*` tools | Fetched directly; never pass through the model |
| Where SPARQL comes from | Hard-coded builders + LLM-authored queries behind a validator | Recipes: declarative definitions in the TogoMCP repository that reference verified MIE examples |
| Where MIE pitfalls live | Copied into `sparql.ts` / `sparql_validator.ts` | Only in MIE files (TogoMCP repository) |
| What the model sees | Keys, queries, CSV bodies | Column names, counts, rates, short Japanese summaries |

## Architecture in one page

```
Researcher's file (read-only)
   │
   ▼
TogoBridge (MCPB, local Node process)
   ├─ table/   ingest (CSV/TSV/XLSX) → DuckDB; deterministic column roles
   ├─ plan/    a fetch plan: destination, recipe, unique IDs, query; send log
   ├─ fetch/   HTTPS only through here: SPARQL POST, TogoID, name resolution
   │           (batching, cache, retry, concurrency limit, timeouts)
   ├─ join/    1:N-preserving joins and per-key aggregation in DuckDB
   ├─ audit/   resolution rate, support counts, summary stats, outliers
   ├─ export/  Excel/CSV with "unresolved" and "send log" sheets
   └─ ui/      MCP Apps views: column confirmation, send confirmation
   │
   ├──► recipe index (served from the TogoMCP deployment; bundled fallback)
   └──► RDF Portal and TogoVar SPARQL, TogoVar API, TogoID API, HGNC REST
```

## Hard rules (do not change without strong reason)

1. **No cell values reach the model.** Tool results contain column names,
   counts, rates, statistics and fixed-form Japanese text. Lists of IDs,
   names, unresolved items and sample values go to MCP Apps views, the
   send log and exported files only. Tests assert this (see
   `tests/leak.test.ts`).
2. **Bounded tool results.** Every model-visible tool result has a size
   cap that does not depend on row count. Never return a table, a list of
   keys or a CSV body to the model.
3. **All network I/O goes through `src/fetch/`,** and every request that
   carries user-derived data (IDs, names) is preceded by a plan and
   written to the send log. A request that is not in a plan is a bug.
4. **No model-initiated sends while confirmation is on.** The tool that
   executes a plan is app-only (`_meta.ui.visibility: ["app"]`) when MCP
   Apps is available. In the fallback mode it is a separate tool that
   relies on Claude Desktop's per-call approval (see specs §6.3).
5. **No SPARQL pitfalls or TogoMCP usage rules in this repository.** Query
   text comes from recipes (`recipes/`, `docs/recipe_spec.md`), which
   reference TogoMCP's published MIE examples by id. TogoMCP is never
   modified for TogoBridge: the dependency is one-way. If an example is
   wrong, report it to TogoMCP; adapt the recipe here.
6. **No LLM-authored SPARQL in the trial version.** Requests outside the
   recipe set are redirected to TogoMCP.
7. **Only user-confirmed identifier columns leave the machine.** Columns
   whose role is not confirmed as `identifier`, and columns listed in the
   `excluded_columns` setting, are never sent.
8. **Original files are read-only.** Everything in DuckDB is derived.
9. **Batches, not loops.** `SELECT DISTINCT` the keys, split into batches,
   send with bounded concurrency.
10. **No embedded SPARQL engine and no `SERVICE` federation.** Joins happen
    in DuckDB.
11. **DuckDB-WASM with EXPORT/IMPORT snapshots** (ported from the
    prototype; see "Known pitfalls"). Claude Desktop may run several
    processes of this server on one workspace, so state is read from disk
    on every call and mutations go through `src/db/store.ts`
    (`withRead` / `withWrite`: workspace lock, one snapshot generation per
    write; specs §6.5). Never trust an in-memory copy of a plan, table or
    setting across calls, and never hold the lock across network I/O.
12. **No native dependencies.** The `.mcpb` must run on Claude Desktop's
    bundled Node on macOS and Windows 11 without codesigning.

## Repository layout (target)

```
togobridge/
├── CLAUDE.md, README.md, LICENSE, CHANGELOG.md
├── manifest.json            MCPB manifest (user_config: see specs §7)
├── package.json, tsconfig.json, vitest.config.ts, .mcpbignore
├── src/
│   ├── index.ts             server entry; registers tools and ui:// resources
│   ├── settings.ts          user_config → typed settings
│   ├── workspace.ts         workspace dir layout            (ported)
│   ├── db/store.ts          DuckDB-WASM, snapshot generations, lock
│   ├── table/
│   │   ├── ingest.ts        CSV/TSV/XLSX → DuckDB            (ported, XLSX reworked)
│   │   ├── probe.ts         column role inference            (ported, improved)
│   │   ├── blast.ts         BLAST hit tables (# Fields: header)
│   │   ├── idkind.ts        accession forms (local, ordered)
│   │   └── manifest.ts      column manifest YAML             (ported)
│   ├── recipes/
│   │   ├── types.ts, build.ts, bind.ts   recipe format, build, binder
│   │   └── loader.ts        reads recipes/bundle.json
│   ├── ops/                 operations: recipes, conversions, resolutions
│   ├── plan/
│   │   ├── plan.ts          build/store fetch plans
│   │   └── sendlog.ts       append-only send log
│   ├── fetch/
│   │   ├── http.ts          POST, retry, timeout, concurrency, cache
│   │   ├── sparql.ts        run a recipe over batched IDs
│   │   ├── batch.ts         batching, cache, deadline for any step
│   │   ├── togoid.ts        ID conversion via TogoID API
│   │   └── hgnc.ts          gene symbols TogoID missed (HGNC REST)
│   ├── join/
│   │   ├── aggregate.ts     per-key aggregation             (from record_enrichment)
│   │   └── join.ts          result table: plans' aggregates LEFT JOINed
│   ├── audit/summarize.ts   counts, rates, stats, Tukey outliers (reworked)
│   ├── export/export.ts     result + unresolved + send log + provenance
│   ├── ui/                  MCP Apps HTML (columns.html, confirm.html)
│   └── tools/               one file per tool, registerXxx(server)
├── skill/togobridge-lite/   skill version of example 1 (TogoMCP tools + code execution)
├── examples/                compound_screening, deg_list (ported); variant_list, gene_list, blast_hits (new)
└── tests/
```

## Common commands

```bash
npm install
npm test                         # vitest; network tests are opt-in
TOGOBRIDGE_LIVE=1 npm test       # also hit real endpoints
npm run build
npm run pack                     # tsc + mcpb pack + mcpb clean → togobridge.mcpb
npm run pack:skill               # → togobridge-lite.skill (skill version, specs §5.6)
npm run docs:recipes             # regenerate docs/recipes.md after changing recipes or ops
```

## Coding standards

- TypeScript strict, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`;
  ESM with `.js` import suffixes.
- `McpServer.registerTool(name, config, handler)`; zod input schemas.
- All filesystem writes go through `src/workspace.ts`.
- No `console.log` (it corrupts the stdio channel); use `console.error`.
- Model-facing text is Japanese, short and templated (`src/tools/messages.ts`).
- DuckDB access goes through `withRead` / `withWrite` (`src/db/store.ts`).

## Known pitfalls (carried over from the prototype)

- **MCPB CLI**: plain `npx mcpb` resolves to another package. In npm
  scripts write `mcpb` (npm puts `node_modules/.bin` first on PATH);
  `node_modules/.bin/mcpb` does not run under Windows `cmd.exe`. By hand,
  run `node_modules/.bin/mcpb`. Run `mcpb clean` after `mcpb pack`.
- **`manifest_version`**: `"0.3"` (checked 2026-11-26: MANIFEST.md names
  0.3 as current; CLI 2.1.2 also accepts the experimental 0.4, which only
  adds the Python `uv` server type).
- **`user_config` `multiple`** works only for `directory` and `file`;
  list settings are comma-separated strings.
- **MCP Apps views are cached by URI** in Claude Desktop: a changed view
  under the same `ui://` URI keeps showing the old HTML. Put the package
  version in view URIs (specs §6.2).
- **Several server processes**: a view's tool calls can reach another
  process than the one that answered the model (spike, 2026-11-27).
- **`.mcpbignore` patterns must be anchored** (`/src/`): an unanchored
  `src/` also drops `node_modules/**/src/` and the bundle fails to start.
  `npm run smoke` unzips and starts the bundle; CI runs it.
- No display-permission prompt appeared for MCPB views on macOS
  (2026-11-27); do not promise one either way in the user guide.
- **Native DuckDB in `.mcpb` fails on macOS** (Library Validation refuses
  dylibs signed with another Team ID; ad-hoc re-signing does not help).
  Hence DuckDB-WASM.
- **DuckDB-WASM Node runtime cannot write the host filesystem** through
  `db.open({ path })`; only `EXPORT DATABASE` / `IMPORT DATABASE` reach
  disk. Do not switch to file-backed databases.
- **IMPORT leaves read handles open**, so re-EXPORT to the same directory
  fails, and on Windows the generation cannot be deleted. Generations are
  never reused, and `releaseFiles` (`src/db/store.ts`) closes leftover
  handles after every call.
- **One DuckDB-WASM instance per process, used by one call at a time**
  (`serialized` in `src/db/store.ts`): concurrent calls crashed inside WASM.
- **Windows refuses to replace an open file**: replace files with
  `replaceFile` (`src/workspace.ts`), not `rename`. CI runs on Windows.
- **DuckDB-WASM resolves every file it reads through fast-glob**: `\`
  (Windows separators) and `( [ {` in a path match nothing ("No files
  found"), and DuckDB expands `{…}` itself. Pass read paths through
  `globSafePath` (`src/db/store.ts`). IMPORT DATABASE cannot take such
  paths, so the store runs `schema.sql`/`load.sql` itself (Windows 11,
  OneDrive workspace, 2026-12-08).
- **DuckDB-WASM logs file errors with `console.log`** (stdout); `src/index.ts`
  redirects it to stderr.
- **Import DuckDB-WASM lazily** (dynamic import inside `loadModule()`), or a
  failed WASM load kills the server before `initialize`.
- **`${HOME}` in a `user_config` default is stored literally** once the
  user presses 保存 in Claude Desktop's settings dialog, and reaches the
  server unexpanded (macOS, 2026-12-04). `src/workspace.ts` expands the
  MCPB path variables itself. The manifest's `tools` list is what the
  install screen shows; keep it in step with the registered tools.
- **Claude Desktop does not show an installed extension's version** (Windows,
  2026-12-10: a check ran an old build). Ask for `list_work` (first line) or
  the log's `version=` line.
- **Windows: the settings save dialog shows boxed 「FSI」「PDI」「LRI」**
  around the extension name and every setting (2026-12-10). Claude
  Desktop's bidi isolates (U+2066–U+2069) rendered by a native dialog;
  not in our manifest, saved values are clean. Cosmetic; reported to
  Anthropic. Tell testers to press 保存 as usual.
- **Windows**: double-clicking `.mcpb` does not install (prototype; again
  with 0.0.10 on Windows 11, 2026-12-08: Windows asks which app should open
  it); install from Claude Desktop's extension settings.
- **XLSX via the DuckDB `excel` extension is unverified under WASM in
  Claude Desktop** (needs a network extension download). Default to a
  pure-JS reader (specs §4.1).

## Status

- [x] Skeleton and port (specs §10): `db/duck.ts` (since removed), `workspace.ts`,
  `table/{ingest,probe,manifest,adapters}.ts`, `audit/{audit,summarize}.ts` (since reworked),
  examples, CI, MCPB packaging; `settings.ts`, `tools/result.ts`,
  `list_work`. Tests pass; `npm run pack` builds `togobridge.mcpb`.
- [x] Licence: MIT, copyright DBCLS (`LICENSE`).
- [x] MCP Apps spike on macOS: MCP Apps adopted (specs §6.2, `docs/spike-mcp-apps.md`, branch `spike/mcp-apps`); `exceljs` for XLSX.
- [x] Two-process DuckDB test: `src/db/store.ts` adopted (specs §6.5).
- [x] `open_table` (CSV/TSV incl. Shift_JIS, XLSX via exceljs; deterministic roles in `table/classify.ts`), column view `ui/columns.html` with app-only `get_columns` / `set_column_roles`, `list_work` on `db/store.ts`. Leak tests in `tests/open_table.test.ts`.
- [x] Recipes in this repository (`docs/recipe_spec.md`): build from a pinned TogoMCP tag (`recipes/TOGOMCP_REF`), batch transforms, binder, weekly drift workflow; first recipe `uniprot_go_terms`.
- [x] Fetch layer `src/fetch/{http,cache,sparql}.ts` (specs §8): allow-list,
  per-host concurrency, backoff, per-item cache in the store, partial
  steps. Fake-server tests in `tests/fetch.test.ts`; live check in
  `tests/fetch.live.test.ts`.
- [x] Plans and the send view (specs §6): `src/plan/{plan,run,sendlog}.ts`,
  tools `list_recipes`, `plan_fetch`, `get_plan_status` (model) and
  `get_plan`, `run_plan`, `discard_plan` (app only), view `ui/confirm.html`,
  recipe loader `src/recipes/loader.ts`, plans in `list_work`. Tests in
  `tests/plan.test.ts` (leaks, cache reuse, two processes). Not yet checked
  by eye in Claude Desktop.
- [x] Join, `summarize`, `export` (specs §9): `src/join/{aggregate,join}.ts`
  build the result table per call (temp table, not stored);
  `src/audit/summarize.ts` (counts, rates, robust stats, low support,
  empty batches, 10-fold check); `src/export/export.ts` (xlsx with 結果,
  未解決, 送信記録, 処理の来歴; csv). `db/duck.ts` and the ported audit code
  removed. Tests in `tests/join.test.ts`.
- [x] Operations (specs §5.5): `src/ops/` (recipes, TogoID conversions,
  gene-symbol resolution with HGNC REST fallback), multi-step plans,
  `src/fetch/{batch,togoid,hgnc}.ts`, expand (1:N) join and chaining on
  derived columns. Tests in `tests/convert.test.ts`; live check in
  `tests/fetch.live.test.ts`.
- [x] Compound name → ChEMBL ID (specs §5.5): `resolve:compound_name`, a
  bundle entry with `use: resolve` (`recipes/compound_name.yaml`), binder
  `bif_or` with `normalize: lowercase`, expand join. Tests in
  `tests/compound.test.ts`; live check in `tests/fetch.live.test.ts`.
- [x] `chembl_ic50_by_target` (specs §5.3): bind `introduce` (VALUES on an
  open variable), drift check on the published example (`check_query`),
  `output.unit` (statistics in nM only). Tests in `tests/ic50.test.ts`.
- [x] `togovar_jp_frequency_clinical` (specs §5.3; recipe_spec §2.3): SPARQL step
  `togovar/clinvar_significance` + REST step `togovar_frequency`
  (`src/fetch/togovar.ts`), every item to both steps (`step_mode: all`),
  later-step columns, normalize `grch38_variant` (hco local IDs), REST
  check in `check-recipes.mjs`. Tests in `tests/togovar.test.ts`.
- [x] rsID → variant: resolution `resolve:rsid` (`recipes/rsid.yaml`,
  `togovar/rsid_consequence`), transform `hco_variant`. Tests in
  `tests/rsid.test.ts` (rsIDs → variants → TogoVar recipe).
- [x] `uniprot_reactome_pathways` (specs §5.3): `reactome/protein_pathway_list`
  (TogoMCP v2.36.0, `recipes/TOGOMCP_REF`), typed-literal `VALUES ?targetAcc`,
  keyed on `?stId`, direct pathways only. Tests in `tests/reactome.test.ts`.
- [x] Measurements, 100–5,000 rows (handoff §4.7): `scripts/measure/`,
  `docs/measurements.md`. Model context stays at 4–7 KB; open issue: tool
  calls longer than the host's timeout (60 s in the SDK client).
- [x] Tool calls longer than the host's timeout: checked in Claude Desktop
  (macOS, a 7.8-minute Reactome step showed 「送信できませんでした」 while it
  went on); plans now run in the background (`startPlan`, `reconcilePlan`
  in `src/plan/run.ts`, heartbeat on the run lock, view polls `get_plan`;
  specs §6.1). Tests in `tests/plan.test.ts`. Not yet checked by eye in
  Claude Desktop.
- [x] Claude Desktop check with the user (macOS, 2026-12-04, 0.0.6–0.0.7):
  install, column view, send view, background runs, compact status view,
  one end notice, 10-fold comparison in the export; no table values in
  model text (send log). Fixes in 0.0.7/0.0.8 (`${HOME}`, manifest tools,
  export only on request, caseless wording, replicate → 分類, log-scale
  outliers, stale running text).
- [ ] User guide in Japanese (handoff §4.7): draft in `docs/user_guide.md`
  with macOS screenshots (`docs/images/`). Windows 11 text added
  (2026-12-10: install from settings, paths, Shift_JIS from Excel, the
  settings dialog's FSI/PDI glyphs, version and logs). Still to do: the
  full send view while running, Windows screenshots (without the
  tester's username), the exact Windows menu labels for installing.
- [x] Gene-list summary for example 3 (specs §5.4): `function:togovar_gene_clinical`
  (HGNC ID → ClinVar P/LP variants of the gene, TogoVar REST, paged, cap
  10,000 with a cut probe), operation output mode `counts` (counts in the
  table, variants in the export's 変異 sheet, totals only to the model).
  Version 2 (2026-12-22): P/LP total counted by the API (`?stat=1`), only
  variants with a Japanese or gnomAD frequency fetched (`plp_total`;
  `examples/gene_list` 14,878 → 1,167 rows); narrowing by coordinates
  considered and not taken (specs §5.4).
  No frequency threshold (DBCLS, 2026-12-07). Tests in `tests/gene.test.ts`;
  live check in `tests/fetch.live.test.ts`. Checked in Claude Desktop
  (macOS, 2026-12-08, `examples/gene_list`, `examples/variant_list`): totals
  only in model text, 変異 sheet 14,878 rows. Cap and defaults to confirm at
  the monthly meeting.
- [x] Windows 11 in Claude Desktop (山本さん, OneDrive folder `ドキュメント`).
  2026-12-09, 0.0.11: example 2 (`examples/deg_list`) end to end: install,
  column view (MCP Apps renders and confirms), Reactome and GO sends
  (16/16), `summarize`, xlsx export. 0.0.9 and 0.0.10 had failed there
  (paths, then file handles). 2026-12-10, 0.0.13: an xlsx saved by Excel
  opens; the exported xlsx opens in Excel; a Shift_JIS CSV saved by
  Japanese Excel (header 「分類」) through example 3: 10/11 symbols
  resolved, 14,878 variants (as on macOS), second plan 42 s, 変異 sheet
  opens. Send log checked: no table values in model text (only a median
  and a quartile that equal cell values; statistics are allowed), largest
  text 1,035 bytes. Offline reading cannot be shown there (Claude itself needs
  the network): `tests/offline.test.ts` and the bundle smoke test cover it; Japanese folder names and two processes are left to CI
  (`windows-latest`); the variant list not repeated. 2026-12-11, 0.0.13: example 1
  (chat B) end to end, same counts as on macOS (7 names → 10 ChEMBL IDs,
  8 with IC50, 18 of 19 rows 10-fold apart); send log checked. All three
  examples now run on Windows 11 (specs §1.3). One
  unexplained 「予期しないエラー」 from `open_table` (2026-12-10 03:47 UTC,
  version unknown, succeeded on retry).
- [ ] Skill version (specs §5.6, decided with 山本さん 2026-12-14): example 1
  only, `.skill` from this repository's releases (TogoMCP not modified),
  trial users get it first. `skill/togobridge-lite/SKILL.md`,
  `npm run pack:skill`, release asset, `scripts/check-skill.mjs` in the
  weekly drift job, `tests/skill.test.ts`. Run in Claude with the TogoMCP
  connector (2026-12-14, skill 0.1.0 and 0.1.1): same IDs, medians and
  18 of 19 rows as the extension; 504 IC50 rows copied into code intact;
  no measured values in the chat. Fixed in 0.1.1/0.1.2: rows counted per
  table row × ChEMBL ID, Japanese throughout, the cloud notice first.
  Guide `docs/skill_guide.md` (draft): settings menu labels and the
  feedback contact still to fill in.
- [x] BLAST hit tables, example 4 candidate (specs §5.7; plan and review in
  `internal_docs/plan-2026-12-16-blast-example.md` §7), branch
  `feat/blast-example`: `src/table/{blast,idkind}.ts`, roles from field
  labels, query column excluded by default (`excluded_reason`), recipes
  `insdc_entry` (`ddbj/entry_by_accession`) and `uniprot_function`,
  `convert:uniprot` from protein accessions by form (`TogoidStep.pattern`),
  `convert:pdb`, `rejected_by_kind`, 理由 in the 未解決 sheet; failed
  batches split in halves on redirect/413/414/502. Tests in
  `tests/blast.test.ts`; live check in `tests/fetch.live.test.ts`. Checked
  in Claude Desktop (macOS, 2026-12-16, build of this branch reporting
  0.0.14, README prompts): 4A 99/99 INSDC hits (RefSeq self-hit not sent);
  4B RefSeq → UniProt 29/42, INSDC 0/41, 17 not sent by form, then
  `convert:pdb` (1 of 29). Send log: no accession in model text (24 texts,
  largest 1,897 bytes). For 「注釈」 Claude never ran `uniprot_go_terms`
  (terms for all 29): once PDB only, once `uniprot_function` (Swiss-Prot,
  1 of 29); both times it then read the BLAST file or an export with
  another tool and looked hits up in TogoMCP/NCBI, naming the excluded
  query and accessions in chat. Hints added (`list_recipes`, plan status,
  server `instructions`, `open_table`/`export` texts, user guide 2.3/8,
  README prompt names GO). summarize flagged the all-empty INSDC route
  batch once as 「問い合わせが合っていない可能性」. Open: names/organisms
  for the 71 hits without UniProt (no RDF Portal source; NCBI would be a
  new destination). 2026-12-17 (after #36): 4A 99/99; 4B with the GO
  prompt: GO 29/29, no file reading, no outside lookups. Three send views
  opened at once and one was missed: plan status now counts other plans
  waiting on the table, and says values are in the export, not the view.
  Selection of example 4 at 5.1.
