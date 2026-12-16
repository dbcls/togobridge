/**
 * Fixed-form Japanese text for model-visible results about recipes and
 * plans. Only names, counts, rates and states; never items or values
 * (CLAUDE.md hard rule 1).
 */

import type { Plan, PlanState } from '../plan/plan.js';
import type { BundleRecipe } from '../recipes/types.js';
import { conversionTargets, GENE_CLINICAL_OP } from '../ops/registry.js';
import { KIND_LABEL_JA, type ColumnKind } from '../table/classify.js';

const MAX_NAME = 40;

export function short(s: string): string {
  return s.length > MAX_NAME ? `${s.slice(0, MAX_NAME - 1)}…` : s;
}

function host(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '（不明）';
  }
}

function pct(n: number, d: number): string {
  return d === 0 ? '—' : `${((100 * n) / d).toFixed(1)}%`;
}

export const STATE_LABEL_JA: Record<PlanState, string> = {
  planned: '確認待ち（未送信）',
  running: '実行中',
  done: '完了',
  partial: '一部未取得',
  failed: '失敗',
  discarded: '取り消し済み',
};

export function recipeLines(recipes: readonly BundleRecipe[], kind?: ColumnKind, resolutions: readonly BundleRecipe[] = []): string {
  const lines: string[] = [];
  if (recipes.length === 0) lines.push('条件に合うレシピはありません。ほかの問い合わせは TogoMCP を使ってください。');
  else {
    lines.push(`使えるレシピ（${recipes.length}件）`);
    for (const r of recipes.slice(0, 20)) {
      lines.push(`- recipe:${r.id}: ${r.title_ja}（入力: ${KIND_LABEL_JA[r.input.kind]} の列）`);
      for (const p of r.params) lines.push(`  パラメータ ${p.name}: ${p.label_ja}${p.default !== undefined ? `（既定 ${p.default}）` : '（必須）'}`);
    }
  }
  const gene = `遺伝子の病原性変異: ${GENE_CLINICAL_OP}（入力: HGNC ID の列）。遺伝子ごとに ClinVar の病原性変異の件数を表に入れ、変異ごとの日本人集団・gnomAD の頻度は書き出しの「変異」シートへ。頻度差の大きい変異を探すには TogoVar のサイトの Advanced Search が向いています。`;
  if (kind === undefined) {
    lines.push('ID の変換: convert:<種類>（遺伝子の ID 同士: uniprot, ensembl_gene, hgnc_id, ncbigene。化合物: chembl, pubchem_cid。UniProt と PDB: uniprot, pdb。タンパク質のアクセッションから uniprot）、遺伝子記号から HGNC ID: resolve:gene_symbol');
    lines.push(gene);
  } else {
    if (kind === 'hgnc_id') lines.push(gene);
    const targets = conversionTargets(kind);
    if (targets.length > 0) lines.push(`ID の変換（TogoID、1対多は行を増やして保持）: ${targets.map((t) => `convert:${t}（${KIND_LABEL_JA[t]}）`).join('、')}`);
    if (kind === 'gene_symbol') lines.push('遺伝子記号から HGNC ID: resolve:gene_symbol（TogoID、変換できなかった記号だけ HGNC）。そのあと hgnc_id の列から convert:uniprot などで変換できます。');
  }
  for (const r of resolutions) {
    const out = 'expand' in r.output ? `、新しい列 ${r.output.columns[0]?.name ?? ''} から次の手順へ` : '';
    const caseless = r.steps.some((s) => s.type === 'sparql' && s.bind.normalize === 'lowercase');
    lines.push(`名前の解決: resolve:${r.id}: ${r.title_ja}（入力: ${KIND_LABEL_JA[r.input.kind]} の列、完全一致のみ${caseless ? '、大文字小文字は区別しない' : ''}${out}）`);
  }
  lines.push('次は plan_fetch(table, column, step) で送信計画を作ります。');
  return lines.join('\n');
}

/** True when each step takes only items of its own form (src/ops/types.ts TogoidStep.pattern). */
function byForm(p: Plan): boolean {
  return p.steps.length > 1 && p.steps.every((s) => s.pattern !== undefined && s.items_label_ja !== undefined);
}

function rejectedKinds(p: Plan): string {
  const k = p.counts.rejected_by_kind;
  return k && k.length > 0 ? `（${k.map((x) => `${x.label_ja} ${x.n}`).join('、')}）` : '';
}

function head(p: Plan): string[] {
  const params = Object.entries(p.params).map(([k, v]) => `${k}=${v}`).join('、');
  const hosts = [...new Set(p.steps.map((s) => host(s.endpoint)))].join('、');
  return [
    `- 手順: ${p.op.title_ja}（${p.op.id} 版${p.op.version}${params ? `、${params}` : ''}）`,
    `- 送信先: ${hosts}${p.steps.length > 1 ? (byForm(p) ? `（項目の形式ごとに送り先の経路を分けます: ${p.steps.map((s) => s.items_label_ja ?? '').join('、')}）` : '（2段目は、1段目で結果のなかった項目だけを送ります）') : ''}`,
    `- 元の列: 表 ${p.source.table} の列 ${short(p.source.column)}`,
  ];
}

export function planCreatedText(p: Plan, confirm: boolean): string {
  const c = p.counts;
  const lines = [
    `送信計画 ${p.id} を作りました（まだ送信していません）。`,
    ...head(p),
    `- 異なる値 ${c.n_distinct}件: 送る項目 ${c.n_items}件（${c.n_batches}回に分けて送信）、形式が合わず送らない ${c.n_rejected}件${rejectedKinds(p)}`,
  ];
  if (c.n_items === 0) lines.push('送る項目がないため、この計画は実行できません。列の種類が正しいか確認してください。');
  else if (!confirm) lines.push('送信前の確認を省略する設定です。plan_fetch を execute=true で呼ぶか、確認画面の「送信する」で実行できます。');
  else lines.push('利用者が確認画面で項目の一覧と問い合わせを確認し、「送信する」を押すのを待ってください（送信は画面からしかできません）。そのあと get_plan_status で結果を確認します。');
  return lines.join('\n');
}

export function planStatusText(p: Plan, newColumn?: string): string {
  const c = p.counts;
  const lines = [`送信計画 ${p.id}: ${STATE_LABEL_JA[p.state]}`, ...head(p)];
  lines.push(`- 送る項目 ${c.n_items}件、形式が合わず送らない ${c.n_rejected}件${rejectedKinds(p)}`);
  const r = p.result;
  if (r) {
    const amb = r.n_ambiguous ?? 0;
    const without = c.n_items - r.n_pending - r.n_with_rows - amb;
    lines.push(
      `- 結果あり ${r.n_with_rows}件（異なる値の ${pct(r.n_with_rows, c.n_distinct)}）、結果なし ${without}件、${amb > 0 ? `あいまい（候補が複数、推測しません）${amb}件、` : ''}未取得 ${r.n_pending}件`,
      `- 取得した行 ${r.n_rows}行、送信 ${r.n_batches_sent}回（失敗・未実施 ${r.n_batches_failed}回）、以前の結果を再利用 ${r.n_cached}件`,
    );
    if (p.steps.length > 1 && r.per_step) {
      lines.push(
        byForm(p)
          ? `- 形式ごとの結果あり: ${r.per_step.map((x, i) => `${p.steps[i]?.items_label_ja ?? `${i + 1}段目`} ${x.n_with_rows}/${x.n_items}件`).join('、')}`
          : `- 段ごとの結果あり: ${r.per_step.map((x, i) => `${i + 1}段目 ${x.n_with_rows}/${x.n_items}件`).join('、')}`,
      );
    }
    if (newColumn && p.output_kind && (p.state === 'done' || p.state === 'partial')) {
      lines.push(`- 新しい列 ${short(newColumn)}（${KIND_LABEL_JA[p.output_kind]}）を表 ${p.source.table} に加えました。この列を plan_fetch の column に指定して、続けて取得できます。`);
    }
    if ((r.n_batches_empty ?? 0) > 0) lines.push(`- 注意: 結果が1行もなかった送信が ${r.n_batches_empty}回あります（問い合わせが合っていない可能性があります）。`);
    if (r.unmatched_rows > 0) lines.push(`- 注意: 項目に対応づけられなかった行が ${r.unmatched_rows}行あり、除きました。`);
  }
  if (p.state === 'running') {
    lines.push(
      `- 送信 ${p.progress?.batches_done ?? 0}回済み${(p.progress?.batches_done ?? 0) <= c.n_batches ? `（予定 ${c.n_batches}回）` : ''}`,
      'バックグラウンドで送信を続けています（数分かかることがあります）。進み具合は確認画面に出ます。終わると確認画面に「送信が終わりました」と出るので、利用者がそれを知らせるまで待ってください。get_plan_status を繰り返し呼んだり、待つためのコマンドを使ったりしないでください。',
    );
  }
  if (p.error) lines.push(`- ${p.error}`);
  if (p.state === 'partial' || p.state === 'failed') lines.push('未取得の分は、確認画面の「未取得の分を再送信」で送り直せます（取得済みの分は送りません）。');
  if (p.state === 'planned') lines.push('利用者が確認画面で「送信する」を押すのを待っています。');
  return lines.join('\n');
}
