// Markdown tables from scripts/measure/run.mjs output (docs/measurements.md).
//
//   node scripts/measure/report.mjs [docs/measurements/results.jsonl]
import { readFileSync } from 'node:fs';

const file = process.argv[2] ?? 'docs/measurements/results.jsonl';
const runs = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const kb = (b) => (b / 1024).toFixed(1);
const s = (ms) => (ms / 1000).toFixed(1);
const sum = (xs, f) => xs.reduce((n, x) => n + f(x), 0);
const model = (c) => c.visibility.startsWith('model');
const label = { compound: 'Example 1: compound names → ChEMBL → IC50 against EGFR', deg: 'Example 2: gene symbols → HGNC → UniProt → GO terms, Reactome pathways' };

const out = [];
for (const ex of [...new Set(runs.map((r) => r.example))]) {
  const rs = runs.filter((r) => r.example === ex).sort((a, b) => a.rows - b.rows);
  out.push(`### ${label[ex] ?? ex}`, '');
  out.push('| Rows | Distinct keys | Table as CSV (KB) | Model-visible results, total (KB) | Largest result (B) | Calls | Time, cold (s) | Time, warm (s) | Requests | Peak RSS (MB) | Workspace (MB) |');
  out.push('|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const r of rs) {
    const cold = r.calls.filter((c) => c.pass === 'cold');
    const vis = cold.filter(model);
    out.push(
      `| ${r.rows} | ${r.distinct_keys} | ${kb(r.table_csv_bytes)} | ${kb(sum(vis, (c) => c.text_bytes + c.structured_bytes))} | ${Math.max(...vis.map((c) => c.text_bytes))} | ${vis.length} | ${s(r.cold_ms)} | ${s(r.warm_ms)} | ${sum(cold, (c) => c.requests)} | ${r.peak_rss_mb} | ${(r.workspace_bytes / 1048576).toFixed(1)} |`,
    );
  }
  out.push('');
  // Per step, first pass: time, requests, failures.
  const steps = rs[0].calls.filter((c) => c.pass === 'cold' && c.tool !== 'run_plan').map((c) => `${c.tool}${c.step ? ` ${c.step}` : ''}`);
  const uniq = [...new Set(steps)];
  out.push(`| Step (cold) | ${rs.map((r) => `${r.rows} rows`).join(' | ')} |`);
  out.push(`|---|${rs.map(() => '---:').join('|')}|`);
  for (const st of uniq) {
    const cells = rs.map((r) => {
      const cs = r.calls.filter((c) => c.pass === 'cold' && `${c.tool}${c.step ? ` ${c.step}` : ''}` === st);
      const ms = sum(cs, (c) => c.ms);
      const req = sum(cs, (c) => c.requests);
      const failed = sum(cs, (c) => c.failed_batches);
      return `${s(ms)} s${req ? `, ${req} req` : ''}${failed ? ` (${failed} failed)` : ''}`;
    });
    out.push(`| ${st} | ${cells.join(' | ')} |`);
  }
  const resend = rs.map((r) => r.calls.filter((c) => c.pass === 'cold' && c.tool === 'run_plan'));
  if (resend.some((x) => x.length)) {
    out.push(`| run_plan (re-send pending) | ${resend.map((x) => (x.length ? `${s(sum(x, (c) => c.ms))} s, ${sum(x, (c) => c.requests)} req (${x.length}×)` : '-')).join(' | ')} |`);
  }
  out.push('');
}
const r0 = runs[0];
out.push(`Definitions of the ${r0.n_model_tools} model-visible tools: ${kb(r0.tool_definitions_bytes)} KB (in context for the whole conversation, independent of rows). TogoMCP ${r0.togomcp_ref}.`);
console.log(out.join('\n'));
