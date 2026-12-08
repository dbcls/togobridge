# Example 3a: Variant list → ClinVar significance and Japanese frequencies

Add ClinVar clinical significance and population frequencies (Japanese
panels and gnomAD) to a case–control variant list keyed by rsID. The
case and control counts stay on the machine.

## Data

File: `variant_list.csv` (10 rows; the counts are made up)

| Column | Role (expected) | Description |
| --- | --- | --- |
| `rsid` | identifier (dbSNP) | the only column to send |
| `gene` | name (gene symbol) | for reading; do not send |
| `cases_alt`, `cases_total`, `controls_alt`, `controls_total` | measurement | never sent |
| `odds_ratio` | measurement | never sent |

Rows worth watching:

- `rs1229984`, `rs334`, `rs72474224` are multi-allelic: one rsID becomes
  two GRCh38 variants (expand join, more result rows than input rows).
- `rs80338943` (GJB2 c.235delC) is a deletion and is far more common in
  Japanese panels than in gnomAD.
- `rs999999999999` does not exist: the one unresolved row.

## Steps

1. `resolve:rsid` — rsID → GRCh38 variant(s) (TogoVar SPARQL).
2. `togovar_jp_frequency_clinical` — ClinVar significance (TogoVar
   SPARQL) and frequencies (TogoVar REST).

## Prompts (Claude Desktop)

```
variant_list.csv を開いてください。
```

After confirming the columns in the view (only `rsid` as identifier):

```
それぞれの変異の日本人集団での頻度と、ClinVarの臨床的意義を付けてください。
```

Send each step, then:

```
結果をまとめて、Excelに書き出してください。
```

## Expected results (live, 2026-12-08)

- 9 of 10 rsIDs resolve to 12 variants.
- Japanese summary columns (`jp_n_panels`, `jp_min_af`, `jp_max_af`,
  `jp_min_gnomad_ratio`, `jp_max_gnomad_ratio`) and the panel columns
  `jga_snp_af`, `bbj1k_af`, `bbj2k_af` are present.
- Spot checks (`tommo_af` / `gnomad_genomes_af`):

  | rsID | Variant | panels | ToMMo | gnomAD |
  | --- | --- | ---: | ---: | ---: |
  | rs671 | 12-111803962-G-A | 7 | 0.193 | 0.0078 |
  | rs1229984 | 4-99318162-T-C | 6 | 0.247 | 0.940 |
  | rs80338943 | 13-20189346-AG-A | 6 | 0.0074 | 0.0003 |
  | rs4988235 | 2-135851076-G-A | 2 | 0.0003 | 0.397 |

- No frequency judgement is made; the user guide points to TogoVar's
  Advanced Search for screening.

## Related

- `docs/specs.md` §5.3, `docs/recipe_spec.md` §2.3,
  `recipes/togovar_jp_frequency_clinical.yaml`
- `tests/togovar.test.ts`, `tests/rsid.test.ts`, `tests/fetch.live.test.ts`
