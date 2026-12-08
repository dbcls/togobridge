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

## Expected results (live, 2026-12-08)

- 10 of 11 symbols resolve; `NOTAGENE1` is unresolved.
- The gene step takes about a minute (≈15,000 variants in all).
- `plp_n` / `plp_with_jp_af` per gene:

  | Gene | HGNC | `plp_n` | `plp_with_jp_af` |
  | --- | --- | ---: | ---: |
  | BRCA2 | HGNC:1101 | 5,661 | 128 |
  | LDLR | HGNC:6547 | 2,140 | 99 |
  | MLH1 | HGNC:7127 | 1,961 | 29 |
  | CFTR | HGNC:1884 | 1,506 | 90 |
  | PTEN | HGNC:9588 | 1,340 | 26 |
  | TP53 | HGNC:11998 | 1,326 | 40 |
  | HBB | HGNC:4827 | 454 | 35 |
  | GJB2 | HGNC:4284 | 286 | 50 |
  | MTHFR | HGNC:7436 | 203 | 27 |
  | ALDH2 | HGNC:404 | 1 | 1 |

  ClinVar changes every month, so expect drift.
- `plp_capped` is empty for every gene (none reaches 10,000).
- The model's summary gives totals only (`件数の合計`), never gene names
  or per-gene counts.
- The export has 結果 (11 rows, 4 new columns), 未解決 (`NOTAGENE1`),
  変異 (one row per variant, ≈15,000 rows), 送信記録 and 処理の来歴.

## Related

- `docs/specs.md` §5.4, `docs/user_guide.md` 「遺伝子のリストから」
- `tests/gene.test.ts` (fake server), `tests/fetch.live.test.ts` (live)
