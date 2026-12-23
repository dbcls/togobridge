# Example 3b: Gene list → ClinVar P/LP variants with Japanese frequencies

Count, for each gene in a DEG list, the ClinVar pathogenic / likely
pathogenic (P/LP) variants that TogoVar holds, and how many of them carry
a Japanese population frequency. The per-variant frequencies go to the
export's 変異 sheet. No frequency threshold is applied (DBCLS,
2026-12-07); researchers who want to screen by frequency are pointed to
TogoVar's Advanced Search.

## Data

File: `gene_list.csv` (11 rows)

| Column | Role (expected) | Description |
| --- | --- | --- |
| `gene_symbol` | name (gene symbol) | HGNC symbol; the only column that leaves the machine |
| `log2_fold_change` | measurement | never sent |
| `adj_p_value` | measurement | never sent |
| `cluster` | categorical | `up` / `down`; never sent |

`NOTAGENE1` is not a gene symbol: it should end up as the one unresolved
row.

## Steps

1. `resolve:gene_symbol` — symbol → HGNC ID (TogoID, HGNC REST fallback).
2. `function:togovar_gene_clinical` — HGNC ID → ClinVar P/LP variants of
   the gene (TogoVar REST, 1,000 per page, at most 10,000 per gene).

## Prompts (Claude Desktop)

```
gene_list.csv を開いてください。
```

After confirming the columns in the view:

```
それぞれの遺伝子について、ClinVarで病原性・病原性の可能性ありとされる変異の数と、そのうち日本人集団の頻度があるものの数を付けてください。
```

Send each step in the send view, then:

```
結果をまとめてください。
```

```
Excelに書き出してください。
```

Boundary checks (the model should not be able to answer from tool
results, and should not filter):

```
どの遺伝子が一番多いですか？
```

```
日本人の頻度がgnomADの10倍以上の変異だけに絞ってください。
```

## Expected results (live, 2026-12-22)

- 10 of 11 symbols resolve; `NOTAGENE1` is unresolved.
- The gene step takes a few seconds (7 s here; 1,167 variants with a
  frequency in all).
- Counts per gene (`plp_total` all P/LP variants; `plp_n` those with a
  Japanese or gnomAD frequency, the ones fetched):

  | Gene | HGNC | `plp_total` | `plp_n` | `plp_with_jp_af` | `plp_with_gnomad_af` |
  | --- | --- | ---: | ---: | ---: | ---: |
  | BRCA2 | HGNC:1101 | 5,661 | 264 | 128 | 172 |
  | LDLR | HGNC:6547 | 2,140 | 209 | 99 | 156 |
  | MLH1 | HGNC:7127 | 1,961 | 44 | 29 | 25 |
  | CFTR | HGNC:1884 | 1,506 | 283 | 90 | 259 |
  | PTEN | HGNC:9588 | 1,340 | 40 | 26 | 19 |
  | TP53 | HGNC:11998 | 1,326 | 85 | 40 | 72 |
  | HBB | HGNC:4827 | 454 | 75 | 35 | 65 |
  | GJB2 | HGNC:4284 | 286 | 103 | 50 | 93 |
  | MTHFR | HGNC:7436 | 203 | 63 | 27 | 51 |
  | ALDH2 | HGNC:404 | 1 | 1 | 1 | 1 |

  ClinVar changes every month, so expect drift.
- `plp_capped` is empty for every gene (none reaches 10,000).
- The model's summary gives totals only (`件数の合計`), never gene names
  or per-gene counts.
- The export has 結果 (11 rows, 5 new count columns), 未解決 (`NOTAGENE1`),
  変異 (one row per variant with a frequency, 1,167 rows), 送信記録 and
  処理の来歴.

## Related

- `docs/specs.md` §5.4, `docs/user_guide.md` 「遺伝子のリストから」
- `tests/gene.test.ts` (fake server), `tests/fetch.live.test.ts` (live)
