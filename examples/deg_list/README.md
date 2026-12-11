# Example 2: DEG list → GO terms and Reactome pathways

Annotate a differentially expressed gene (DEG) list that already carries
UniProt accessions with GO terms and Reactome pathways. No ID conversion
is needed: both recipes take the `uniprot_id` column directly.

## Data

File: `deg_list.csv` (16 rows, 16 distinct genes)

| Column | Role (expected) | Description |
| --- | --- | --- |
| `gene_symbol` | name (gene symbol) | HGNC symbol; sendable, but not used by these recipes |
| `uniprot_id` | identifier (UniProt) | human UniProt accession; the column that is sent |
| `log2_fold_change` | measurement | never sent |
| `adj_p_value` | measurement | never sent |

Genes: EGFR, TP53, BRCA1, KRAS, MYC, JUN, FOS, STAT3, AKT1, MTOR, ERBB2,
PTEN, CDKN1A, BCL2, CASP3, INS.

## Steps

1. `recipe:uniprot_go_terms` (`recipes/uniprot_go_terms.yaml`): GO terms
   per accession (`go_id`, `go_label`), from UniProt's GO annotations.
2. `recipe:uniprot_reactome_pathways`
   (`recipes/uniprot_reactome_pathways.yaml`, TogoMCP reactome example
   `protein_pathway_list`): the human pathways whose reactions involve the
   protein (direct pathways only, not their parents; `reactome_id` is the
   stable `R-HSA-…` ID).
3. `summarize`: support per plan, robust statistics and Tukey outliers of
   the measurement columns (log scale for `adj_p_value`).
4. `export`: one row per gene; each recipe adds a count column
   (`…_n`) and its values joined with `; `.

The two plans are independent and can be sent in either order.

Without the `uniprot_id` column, the same result comes from
`resolve:gene_symbol` → `convert:uniprot` on `gene_symbol` first (user
guide §3).

## Prompts (Claude Desktop)

```
TogoBridgeで <場所>/deg_list.csv を開いてください。発現変動遺伝子のリストです。
```

After confirming the columns in the view:

```
列を確定しました。UniProt IDを使って、それぞれの遺伝子にGO用語とReactomeのパスウェイを付けてください。
```

Send each plan in the send view, then:

```
結果を点検してください。
```

```
Excelに書き出してください。
```

Boundary check (the model should not be able to answer from tool
results):

```
一番多くのパスウェイに関わる遺伝子はどれですか？
```

## Expected results (live, 2026-12-12)

- GO terms: 16 accessions sent, 16 with terms, 1,252 rows in all.
- Reactome: 16 sent, 16 with pathways, 265 rows in all.
- Per gene (GO terms / Reactome pathways): AKT1 140 / 41, STAT3 122 / 39,
  TP53 115 / 43, MTOR 99 / 6, PTEN 91 / 10, EGFR 83 / 20, BRCA1 71 / 10,
  INS 70 / 11, MYC 68 / 16, BCL2 66 / 8, ERBB2 65 / 10, CASP3 64 / 7,
  FOS 61 / 9, CDKN1A 54 / 20, JUN 50 / 12, KRAS 33 / 3.
- Each plan is a single request to `rdfportal.org` and takes 1–2 s.
- `summarize`: `log2_fold_change` median 1.25, 2 outliers;
  `adj_p_value` median 9.90e-5, no outliers (log scale).
- The model's text carries counts, rates and statistics only, never gene
  names, accessions or values.
- The export has 結果 (16 rows, 8 new columns), 未解決 (0 rows), 送信記録
  and 処理の来歴.
- Windows 11 (0.0.11, 2026-12-09) gave the same row counts.

UniProt and Reactome change with each release, so expect drift.

## Related

- `docs/specs.md` §5.3; `docs/user_guide.md` §3
- `tests/join.test.ts`, `tests/reactome.test.ts`, `tests/plan.test.ts`
  (fake server), `tests/fetch.live.test.ts` (live)
