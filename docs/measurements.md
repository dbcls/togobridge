# Measurements: model context and time against table size

Handoff §4.7 (仕様書2.3): how much of the model's context TogoBridge uses,
and how long the work takes, as the researcher's table grows from 100 to
5,000 rows. Measured 2026-12-03 on macOS (Apple M1 Pro, 16 GB, Node
22.14) against the live endpoints, TogoMCP v2.36.0. Raw records:
`docs/measurements/results.jsonl` (one line per run, including the text the
model saw for every call).

## Method

`scripts/measure/run.mjs` builds a table of each size, then calls the
tools in process through an in-memory MCP client, in the order the model
would. Confirmation is off (`execute: true`); `set_column_roles` stands in
for the column view, and `run_plan` for the send view's 未取得の分を再送信.

- **Example 1** (compound screen): two replicates per compound, so the
  distinct names are half the rows; 5 % are internal codes that resolve to
  nothing. Names are drawn (fixed seed) from ChEMBL approved drugs
  (`scripts/measure/data/approved_drugs.txt`). Chain: `resolve:compound_name`
  → `chembl_ic50_by_target` (EGFR, CHEMBL203) → `summarize` with the
  10-fold comparison → `export`.
- **Example 2** (DEG list): one row per gene, gene symbols only, drawn from
  reviewed human UniProt entries (`scripts/measure/data/uniprot_human.tsv`).
  Chain: `resolve:gene_symbol` → `convert:uniprot` → `uniprot_go_terms` and
  `uniprot_reactome_pathways` → `summarize` → `export`.

Each size runs in its own process and workspace, twice: **cold** (empty
cache, everything is sent) and **warm** (a renamed copy of the table in the
same workspace: everything comes from the cache, so the time is
TogoBridge's own work). "Model-visible results" counts every result text
the model reads in the cold pass, including the column view's
`set_column_roles` text, plus `structuredContent` (a table name or plan
ID). "Table as CSV" is what pasting the table into the chat would cost.
Requests are batches actually sent, from the send log.

## Results

### Example 1: compound names → ChEMBL → IC50 against EGFR

| Rows | Distinct keys | Table as CSV (KB) | Model-visible results, total (KB) | Largest result (B) | Calls | Time, cold (s) | Time, warm (s) | Requests | Peak RSS (MB) | Workspace (MB) |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 100 | 50 | 2.7 | 4.3 | 1041 | 8 | 3.2 | 0.5 | 2 | 428 | 0.2 |
| 500 | 250 | 12.9 | 4.3 | 1051 | 8 | 2.8 | 0.7 | 7 | 459 | 0.6 |
| 1000 | 500 | 26.0 | 4.5 | 1162 | 8 | 3.2 | 0.9 | 14 | 454 | 1.1 |
| 5000 | 2500 | 127.6 | 4.5 | 1169 | 8 | 17.8 | 2.4 | 65 | 588 | 5.1 |

| Step (cold) | 100 rows | 500 rows | 1000 rows | 5000 rows |
|---|---:|---:|---:|---:|
| open_table | 0.9 s | 0.9 s | 0.9 s | 0.9 s |
| set_column_roles | 0.0 s | 0.0 s | 0.0 s | 0.0 s |
| list_recipes | 0.0 s | 0.0 s | 0.0 s | 0.0 s |
| plan_fetch resolve:compound_name | 1.1 s, 1 req | 1.0 s, 5 req | 1.2 s, 10 req | 12.4 s, 50 req |
| plan_fetch recipe:chembl_ic50_by_target | 0.9 s, 1 req | 0.5 s, 2 req | 0.6 s, 4 req | 2.9 s, 15 req |
| summarize | 0.1 s | 0.1 s | 0.2 s | 0.5 s |
| export | 0.2 s | 0.3 s | 0.4 s | 1.1 s |

### Example 2: gene symbols → HGNC → UniProt → GO terms, Reactome pathways

| Rows | Distinct keys | Table as CSV (KB) | Model-visible results, total (KB) | Largest result (B) | Calls | Time, cold (s) | Time, warm (s) | Requests | Peak RSS (MB) | Workspace (MB) |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 100 | 100 | 1.9 | 6.2 | 1433 | 10 | 32.6 | 1.0 | 6 | 414 | 0.8 |
| 500 | 500 | 9.4 | 6.0 | 1337 | 10 | 11.9 | 1.7 | 16 | 433 | 4.3 |
| 1000 | 1000 | 18.7 | 6.0 | 1348 | 10 | 39.8 | 2.6 | 32 | 486 | 8.5 |
| 5000 | 4989 | 93.4 | 6.8 | 1457 | 11 | 994.4 | 9.4 | 158 | 853 | 45.0 |

| Step (cold) | 100 rows | 500 rows | 1000 rows | 5000 rows |
|---|---:|---:|---:|---:|
| open_table | 0.9 s | 0.9 s | 0.8 s | 0.9 s |
| set_column_roles | 0.0 s | 0.0 s | 0.0 s | 0.0 s |
| list_recipes | 0.0 s | 0.0 s | 0.0 s | 0.0 s |
| plan_fetch resolve:gene_symbol | 1.1 s, 1 req | 1.2 s, 1 req | 2.3 s, 3 req | 8.8 s, 19 req |
| plan_fetch convert:uniprot | 1.0 s, 1 req | 1.0 s, 1 req | 1.1 s, 2 req | 4.7 s, 10 req |
| plan_fetch recipe:uniprot_go_terms | 0.7 s, 1 req | 0.7 s, 3 req | 1.0 s, 6 req | 3.5 s, 26 req |
| plan_fetch recipe:uniprot_reactome_pathways | 28.6 s, 3 req | 7.4 s, 11 req | 33.6 s, 21 req | 602.3 s, 72 req (2 failed) |
| summarize | 0.1 s | 0.2 s | 0.3 s | 1.3 s |
| export | 0.2 s | 0.4 s | 0.6 s | 2.2 s |
| run_plan (re-send pending) | - | - | - | 370.7 s, 31 req (1×) |

Definitions of the 7 model-visible tools: 5.2 KB (in context for the whole conversation, independent of rows). TogoMCP v2.36.0.

## Findings

1. **Model context does not grow with the table.** The model reads 4.3–4.5
   KB in example 1 and 6.0–6.8 KB in example 2, from 100 to 5,000 rows,
   plus 5.2 KB of tool definitions. The largest single result is 1.5 KB,
   under the 2 KB cap. The table itself would be 2.7–128 KB pasted into the
   chat, and the model would then still have to do the joins and the
   statistics.
2. **Time is the endpoints'.** TogoBridge's own work (warm pass) is 0.5–2.4
   s in example 1 and 1.0–9.4 s in example 2. Example 1 takes 18 s at
   5,000 rows. Example 2 takes under 40 s up to 1,000 genes; at 5,000 genes
   it takes 16.6 minutes, almost all of it Reactome.
3. **The Reactome step is slow and uneven.** 100 genes took 28.6 s (3
   batches) but 500 genes 7.4 s (11 batches): the same query runs at very
   different speeds on RDF Portal's EBI endpoint at different times. At
   5,000 genes (5,036 UniProt entries, 103 batches) the first call stopped
   at the 10-minute run deadline with 1,536 items pending (29 batches not
   started, 2 timed out at 120 s); one re-send finished them in 6.2
   minutes. The deadline, the partial state and the re-send worked as
   designed, and nothing was sent twice.
4. **Memory.** Peak resident memory is 0.4–0.6 GB in example 1 and up to
   0.85 GB for example 2 at 5,000 genes (DuckDB-WASM holding the expanded
   tables). The workspace grows to 45 MB. Worth watching on 8 GB machines.

## Tool calls longer than the host's timeout (fixed 2026-12-04)

The MCP TypeScript SDK client gives up on a request after **60 s** unless
the caller sets another timeout or the server sends progress
notifications; TogoBridge sends none. The first run of this script used
that default and failed at 500 genes and above (`MCP error -32001: Request
timed out` during the Reactome step), although the server would have
carried on and stored the results. Those sizes were rerun with a
20-minute client timeout; the other runs used the default, and none of
their calls took over 60 s.

If Claude Desktop applies a similar limit to `plan_fetch(execute)` and
`run_plan`, a researcher's Reactome step on a few hundred genes ends in an
error instead of a status, even though the data arrives. This has to be
checked in Claude Desktop (macOS and Windows 11) with a plan that runs
longer than 60 s. Possible fixes, to choose after that check:

- run plans in the background: `run_plan` returns at once, and the model
  and the view follow `get_plan_status`;
- cap one call's run below the host's limit (for example 45 s), leaving the
  rest pending for the next call;
- send progress notifications while a plan runs (helps only if the host
  resets its timeout on progress).

Checked in Claude Desktop 0.0.3 on macOS (2026-12-04), 2,000 genes not
queried before (`deg_2000_fresh`): the Reactome step ran 7 min 49 s (41
batches, all ok). The view showed 「送信できませんでした」 while the server
carried on; the message went away when the view was rebuilt and read the
plan again. The model learnt of the end only when asked. A first run on
the 2,000 genes of the measurement set took 14 s: RDF Portal answered 40 of
41 batches from its own cache.

Fix: plans run in the background (specs §6.1). `run_plan` and
`plan_fetch(execute=true)` return after at most 20 s; the view polls the
plan and reports the end to the model.

Checked with 0.0.4 (2,000 new genes): the Reactome step ran 7 min 38 s;
`run_plan` returned 実行中 after 20 s and the view showed the progress, no
error. The chat had a shell tool, and the model waited with `sleep` and
called `get_plan_status` three times; each call opened another view, and
at the end four views reported to the model at once. 0.0.5 reports only
from the view that sent, keeps status views small, and asks the model to
wait for the user.

## Reproduce

```bash
npm run build
node scripts/measure/fetch-fixtures.mjs            # only to refresh the ID lists
node scripts/measure/run.mjs --sizes 100,500,1000,5000
node scripts/measure/report.mjs > tables.md
```
