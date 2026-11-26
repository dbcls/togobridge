# Changelog

## [Unreleased]

### Added
- Repository skeleton: build, test, MCPB packaging and CI, ported from the
  TogoBench prototype v0.1.0 (DuckDB-WASM with snapshot persistence,
  workspace layout, CSV ingest, column-role probe, audit and summary
  helpers, example data). Ported modules are not yet exposed as tools.
- Settings from `user_config` (`src/settings.ts`), the size-capped
  model-result helper (`src/tools/result.ts`) and the `list_work` tool.
