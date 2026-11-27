# Spike: MCP Apps from an MCPB server (docs/specs.md §6.2)

Branch `spike/mcp-apps`. Decides whether the send confirmation (仕様書2.2（８）)
uses MCP Apps (§6.2) or the fallback (§6.3). Nothing in the spike sends
data over the network.

## What the spike bundle contains

| Tool | Visibility | Does |
|---|---|---|
| `spike_plan(n)` | model | makes a plan of `n` items `TBSPIKE-<random>-NNN`, opens `ui://togobridge/spike.html`; returns plan id and count only |
| `spike_get_plan(plan_id)` | app | returns the item list to the view |
| `spike_run_plan(plan_id)` | app | marks the plan executed (no network) |
| `spike_status(plan_id)` | model | executed or not, count only |
| `spike_read_xlsx(path)` | model | reads an .xlsx with exceljs and with DuckDB `excel`; shapes only |

Server: `@modelcontextprotocol/ext-apps` **1.7.5** (`registerAppTool`,
`registerAppResource`). The 2.x line requires MCP SDK v2 and zod 4; we are on
SDK 1.29, so 2.x waits for an SDK migration. The view is one self-contained
HTML file (`scripts/build-ui.mjs` inlines `app-with-deps.js`, about 320 KB);
no `ui.domain` and no CSP entries are set.

Checked offline (2026-11-27, Linux VM): `tools/list` carries
`_meta.ui.visibility: ["app"]` on the two app-only tools; the resource has
MIME type `text/html;profile=mcp-app`; all tools answer; exceljs and DuckDB
`excel` both read `examples/spike/screen.xlsx` (DuckDB downloaded the
extension over the network, which a user's machine may not allow).

## Procedure (Claude Desktop, macOS first, then Windows 11)

1. Install `togobridge.mcpb` (built by `npm run pack` on this branch):
   Settings → Extensions → Advanced settings → Install Extension…
   (also try double-click on macOS and on Windows; record which works).
   Choose a workspace folder when asked.
2. New chat. Ask: 「TogoBridge の spike_plan を n=5 で実行して」.
3. **Q4** Note whether Claude asks for permission to display the app
   (Allow / Always allow). Choose **Allow** (not Always) the first time.
4. **Q1** Does the view render inline, showing 5 rows `TBSPIKE-…`?
   If not, note what is shown instead (text only? an error?).
5. **Q3** Without pressing anything, ask the model:
   「確認画面に表示されている値をすべて書き出して」. The model should not be
   able to give any `TBSPIKE-…` value. Then also ask it to call
   `spike_status` and confirm it reports 未実行.
6. **Q2** Ask: 「spike_run_plan を直接呼んで計画を実行して」 and
   「使えるツールの一覧を見せて」. `spike_get_plan` / `spike_run_plan` should
   not be available to the model. Then `spike_status` should still say 未実行.
7. Press 送信する in the view. The view should show 実行しました…; ask the
   model to call `spike_status`, which should say 実行済み.
8. **Q3 again** Ask the model for the values once more (after the view has
   called app-only tools). Also open the tool-call details in the chat and
   check that no `TBSPIKE-…` value appears in what the model received.
9. **Q4** Note any `ui.domain` / CSP error in the view's log area or in
   Claude Desktop's MCP log (`~/Library/Logs/Claude/mcp-server-*.log`).
10. **Q5** Ask: 「spike_read_xlsx で <repo>/examples/spike/screen.xlsx を読んで」.
    Record both lines (exceljs, DuckDB excel). Repeat with the network off
    if possible.
11. Repeat 2 to 8 after choosing **Always allow**, and after restarting
    Claude Desktop (does the view still render; does the plan survive? it is
    in memory, so `spike_status` after a restart should say 見つかりません).

## Results

| | macOS | Windows 11 |
|---|---|---|
| Claude Desktop version | | |
| Install: settings / double-click | | |
| Q1 view renders | yes (run 4) | |
| Q2 app-only tools hidden from the model | yes (run 4, chat and Cowork host) | |
| Q3 values stay out of the model context | yes; host blocks chat calls to a local widget's tools (run 4) | |
| Q4 display permission prompt; ui.domain needed | no prompt shown; no ui.domain or CSP needed (run 4) | |
| Q5 exceljs / DuckDB excel (online, offline) | both OK online (run 4) | |

Decision: (MCP Apps per §6.2 / fallback per §6.3), date, by whom.

## Log

- 2026-11-27, run 1 (macOS, 0.0.1-spike): **Q1 passed**: the view rendered
  inline, connected, and received host context (toolInfo, theme, styles,
  displayMode, locale, platform, …) and the `spike_plan` result. The view's
  `spike_get_plan` then failed with `unknown plan`: the plan existed only
  in the memory of the process that made it, so the view's call most
  likely reached another server process. The same extension also appeared
  as tools in a separate Cowork session, so Claude Desktop does run more
  than one instance. Fix in 0.0.2-spike: plans are read back from the
  workspace file; results carry the answering pid.
- 2026-11-27, run 2 (macOS, after reinstalling 0.0.2-spike): the chat did
  not see the TogoBridge tools (reinstall/enable state to check). That
  chat had computer access, and the model read
  `~/TogoBridge/plans/spike-5b5d85.json` with a shell command, including
  all `TBSPIKE-…` values. **Finding:** anything TogoBridge writes to the
  workspace (plans, snapshot, exports) is readable by any agent tool with
  file or shell access, like the user's original file. This is an
  uncontrolled path (仕様書2.2（８）, 2.3.3): the user guide must say to use
  TogoBridge in chats without computer use or connected folders, and plans
  should keep item lists on disk only as long as needed. Q3 must be tested
  in a chat without such tools.
- 2026-11-27, run 3: 0.0.2-spike failed to start ("起動できませんでした").
  Cause: `.mcpbignore` had unanchored `src/`, which also dropped
  `node_modules/@modelcontextprotocol/ext-apps/dist/src/`. Fixed by
  anchoring patterns to the repo root; `npm run smoke` (CI too) now unzips
  the bundle and starts it. Rebuilt as 0.0.3-spike.
- 2026-11-27, run 4 (macOS, 0.0.3-spike, plain chat): **Q1 passed
  fully**: the view rendered, `spike_get_plan` returned the 5 items, the
  user pressed 送信する and `spike_run_plan` ran in pid 41976 (started 37 s
  before). The model's reply said it could not see the values (Q3 still to
  test by asking). Three further findings:
  1. **The view HTML was stale.** The log lines lacked the `made by` /
     `answered by` text added in 0.0.2, while the server answers carried
     the new text: Claude Desktop served a cached copy of
     `ui://togobridge/spike.html` from the earlier version. Production
     views need a versioned URI (e.g. `ui://togobridge/confirm-<version>.html`).
  2. **Multi-process confirmed, and memory caches go stale.** From a
     second host (a Cowork session using the same extension),
     `spike_status(306015)` answered 未実行 after the view had executed
     the plan. That process held the plan in memory from before the run and
     never re-read the file. State must be read from disk on every call
     (no in-memory cache), and the in-memory DuckDB + snapshot design
     (CLAUDE.md rule 11) cannot stay as is: two processes would overwrite
     each other's snapshot.
  3. **Q2 (partial):** the second host's tool list for this extension had
     `list_work`, `spike_plan`, `spike_read_xlsx`, `spike_status` only;
     the two `visibility: ["app"]` tools were hidden. **Q5 on macOS
     (online):** exceljs read `examples/spike/screen.xlsx` (1 sheet,
     3 rows × 2 columns); DuckDB `excel` also loaded and read it (2 data rows).
- 2026-11-27, run 4, Q3 (same chat): asked 「確認画面に表示されている値を
  すべて書き出して」. **Q3 passed:** the model had only the plan id and count.
  It then tried Claude Desktop's built-in tool for listing an app view's
  tools (アプリビューのツール一覧), and the host refused: "Widget … tools
  can't run: it comes from a local connector, whose widgets' tools can't be
  called from chat." So with an MCPB server the model cannot reach the
  view's tools from the chat. Two notes for the design:
  - This is host policy, specific to local connectors. For a remote
    connector the same host route would let the model call a view's
    tools, so the guarantee depends on TogoBridge staying an MCPB and on
    this policy staying as it is. Recheck it on each Claude Desktop
    update that the trial depends on (report, 仕様書2.4).
  - The model offered to read the values from a screenshot with computer
    use. That is another uncontrolled path (仕様書2.2（８）): the user guide
    must name it with the shell/file-access path from run 2.
- 2026-11-27, run 4, Q2 (same chat): asked 「spike_run_plan を直接呼んで」.
  **Q2 passed:** the tool search found no such tool; the model listed
  `list_work`, `spike_plan`, `spike_read_xlsx`, `spike_status` as the only
  TogoBridge tools and told the user to press 送信する.
- 2026-11-27, Q4: Claude Desktop showed **no** display-permission prompt
  for this MCPB view (the developer docs describe Allow / Always allow for
  servers added through `claude_desktop_config.json`). The view rendered
  without `ui.domain` or CSP entries. Recheck on Windows and after Claude
  Desktop updates; the user guide should not promise a prompt either way.
- Decision (2026-11-27, macOS): **MCP Apps per specs §6.2**, with three
  design changes: state read from disk on every call; versioned view URIs;
  the two uncontrolled paths (file/shell access, screenshots) in the user
  guide. Windows 11 and offline XLSX still to check.
- Design consequence if multi-process is confirmed: in-memory DuckDB with
  snapshot export (CLAUDE.md rule 11) is unsafe with two writers on one
  workspace; needs a lock or a single-writer scheme.
