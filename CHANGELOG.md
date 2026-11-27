# Changelog

## [Unreleased]

### Added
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
