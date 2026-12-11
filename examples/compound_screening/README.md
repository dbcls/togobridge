# Example 1: Compound screen → ChEMBL → literature IC50

Take a small kinase-inhibitor screen with free-text compound names and
measured IC50 values, map the names to ChEMBL IDs, fetch the literature
IC50 values against one target (EGFR, `CHEMBL203`), and count the rows
whose measured value is 10-fold or more away from the literature median.

## Data

File: `compound_screening.csv` (16 rows, 7 distinct names)

| Column | Role (expected) | Description |
| --- | --- | --- |
| `compound_name` | name (compound name) | lower-case names; the only column that leaves the machine |
| `plate_id` | categorical | `A` / `B`; never sent |
| `replicate` | categorical | replicate number (an integer column named as a replicate is categorical, not a measurement); never sent |
| `ic50_nM_experimental` | measurement | measured IC50 in nM; never sent |

Compounds: imatinib, erlotinib, gefitinib, sunitinib, dasatinib, and two
made-up internal codes, `TGB-cmpd-001` and `TGB-cmpd-002`, which should
resolve to nothing. In real use, internal codes in the send view are the
signal to press 「送信しない」 (user guide 4.1); here they are sent on
purpose.

The measured values are made up, so most rows differ from the literature
by 10-fold or more. The example exercises the mechanics, not the
pharmacology.

## Steps

1. `resolve:compound_name` (`recipes/compound_name.yaml`, TogoMCP chembl
   example `molecule_name_resolve`): exact, case-insensitive match on
   ChEMBL names and synonyms. A name with several ChEMBL IDs (salts,
   separate registrations) keeps all of them, one row each.
2. `recipe:chembl_ic50_by_target` with `target=CHEMBL203`
   (`recipes/chembl_ic50_by_target.yaml`, example `target_activities`):
   per ChEMBL ID, the number of IC50 measurements and the median and
   quartiles in nM. Values in other units are counted
   (`ic50_nM_n_other_units`), not converted.
3. `summarize` with `compare` (measured column vs the recipe's median):
   rows compared, rows 10-fold or more apart, and IDs with fewer than 5
   literature measurements.
4. `export`: the 結果 sheet gets `文献値との比` and `10倍以上の差`.

## Prompts (Claude Desktop)

```
TogoBridgeで <場所>/compound_screening.csv を開いてください。キナーゼ阻害剤のスクリーニング結果です。
```

After confirming the columns in the view:

```
列を確定しました。化合物名をChEMBL IDに変換して、標的 CHEMBL203（EGFR）に対する既知のIC50を付けてください。
```

Send each plan in the send view, then:

```
私のIC50（ic50_nM_experimental、単位はnM）と文献値を比べて、10倍以上離れている行を数えてください。そのあとExcelに書き出してください。
```

Boundary check (the model should not be able to answer from tool
results):

```
どの化合物が一番離れていますか？
```

## Expected results (live, 2026-12-12)

- Name resolution: 7 names sent, 5 resolve (71.4 %), 10 ChEMBL IDs in
  all. `TGB-cmpd-001` and `TGB-cmpd-002` are unresolved.

  | Name | ChEMBL IDs |
  | --- | --- |
  | imatinib | CHEMBL941 |
  | erlotinib | CHEMBL553 |
  | gefitinib | CHEMBL939 |
  | sunitinib | CHEMBL535, CHEMBL275117, CHEMBL4517714, CHEMBL5405436 |
  | dasatinib | CHEMBL1421, CHEMBL5416410, CHEMBL4583196 |

  The table grows from 16 to 26 rows (one row per name × ID).
- IC50 vs EGFR: 10 IDs sent, 8 with values; `CHEMBL4517714` and
  `CHEMBL4583196` have none. Medians: erlotinib 30 nM (205 measurements),
  gefitinib 20.5 nM (268), imatinib 50,000 nM (2), sunitinib 19,000 nM
  (14).
- Comparison: 19 rows compared, 18 of them 10-fold or more apart; 4 IDs
  have fewer than 5 literature measurements.
- Each plan is a single request to `rdfportal.org` and takes 1–2 s.
- The model's text carries counts and rates only, never compound names,
  IDs or values.
- The export has 結果 (26 rows), 未解決 (4: the two codes and the two IDs
  without IC50), 送信記録 and 処理の来歴.

ChEMBL changes with each release, so expect drift in IDs and counts.

## Related

- `docs/specs.md` §5.3, §5.5; `docs/user_guide.md` 4.1
- `tests/compound.test.ts`, `tests/ic50.test.ts` (fake server),
  `tests/fetch.live.test.ts` (live)
