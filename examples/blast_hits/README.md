# Example 4 (candidate): BLAST hit table → sequence provenance and protein annotation

Attach, to each hit of an NCBI BLAST search, what the public databases know
about the subject sequence: for nucleotide hits the organism and the
record's definition line (strain or isolate name) from DDBJ; for protein
hits the UniProt entry, its GO terms and whether a PDB structure exists.

This example is the one where the **resolution rate is the answer**, not a
footnote: many hits of a protein search cannot be followed to UniProt (no
TogoID route for their accession form, or no UniProt entry), and "N of 100
hits could not be followed, for these reasons" is itself the finding.

Status: candidate. The proposal (§4, §5.1) carries four candidate examples and
three are implemented; the selection happens in 5.1. Implemented on
2026-12-16 (docs/specs.md §5.7); the plan, what was verified against the
live endpoints and what changed on review are in
`internal_docs/plan-2026-12-16-blast-example.md`.

## Data

Two real NCBI Web BLAST downloads ("Download → Hit table (text)"), provided by
a collaborator. File names are the ones NCBI produces, keyed by the request id
(RID); the parser must cope with them as they arrive.

| File | Program | Query | Database | Rows |
| --- | --- | --- | --- | --- |
| `4C1ZDRK0016-Alignment.txt` | blastn | `NC_001781.1` (human orthopneumovirus / RSV-B genome, 15,225 nt) | `core_nt` | 100 |
| `4C217A5G016-Alignment.txt` | blastp | `NP_049621.1` (DNA topoisomerase II large subunit, Escherichia phage T4, 516 aa) | `nr_cluster_seq` | 100 |

The file is TSV preceded by a `#` comment block; column names come from its
`# Fields:` line (12 columns for blastn, 13 for blastp with `% positives`).

| Column | Role (expected) | Description |
| --- | --- | --- |
| `subject acc.ver` | identifier | the only column that leaves the machine |
| `query acc.ver` | identifier, excluded by default | on a BLAST of an unpublished sequence this is a local identifier, and no recipe needs it |
| `% identity`, `% positives` | measurement | never sent |
| `alignment length`, `mismatches`, `gap opens` | measurement | never sent |
| `q. start`, `q. end`, `s. start`, `s. end` | measurement | never sent |
| `evalue`, `bit score` | measurement | never sent |

Accession forms present (counted from these two files; `tests/blast.test.ts`):

- blastn: 99 INSDC nucleotide accessions (KU316xxx, MG642xxx, KP258xxx,
  KJ7234xx, OK, PQ, OQ, LC, KF, AY) and the self-hit `NC_001781.1`, which
  is RefSeq and therefore not an INSDC record: never sent, reason in the
  export.
- blastp: RefSeq 42 (`YP_` 24, `WP_` 12, `NP_` 6); INSDC protein 41 (three
  letters + five digits, e.g. `WPK35270.1`); INSDC protein 16 in the
  seven-digit form (`ELF3490101.1`, many from metagenome-assembled
  genomes); one PDB chain (`8YO3_C`).

Live results (2026-12-16):

- 4A: 99 of the 99 INSDC hits have an entry in DDBJ (RDF Portal) in
  Claude Desktop (14:46 JST); `PQ591399.1` was missing in an earlier run
  the same day and answers now. `organism` is free text and varies for one virus
  (`Human respiratory syncytial virus B`, `human respiratory syncytial
  virus`, …): read it, do not group on it.
- 4B: RefSeq → UniProt 29 of 42 (most `WP_` have no UniProt entry); INSDC
  three letters + five digits → UniProt 0 of 41; the seven-digit form and
  the PDB chain have no route and are not sent (dropping the chain would
  give `8YO3` → P07065, another chain's protein). The 29 UniProt entries
  all have GO terms; one (P09176, reviewed) has a function text.

## Steps

4A (nucleotide hits)

1. `open_table` — parse the hit table; roles come from the `# Fields:` line.
2. `recipe:insdc_entry` — INSDC accession (versioned) → organism and
   definition line (TogoMCP `ddbj/entry_by_accession`), 25 per batch.
   Sequence length, taxon, BioProject/BioSample and PubMed are not offered:
   no TogoMCP example gives them as published (docs/specs.md §5.7).

4B (protein hits)

1. `open_table`.
2. `convert:uniprot` — protein accession → UniProt through TogoID, one route
   per form (RefSeq, INSDC three letters + five digits); other forms are not
   sent.
3. `recipe:uniprot_go_terms` (and `recipe:uniprot_function` for reviewed
   entries) on the new `uniprot` column.
4. `convert:pdb` on the `uniprot` column — PDB entries (1:N, rows repeat).

## Prompts (Claude Desktop)

```
4C1ZDRK0016-Alignment.txt を開いてください。
```

After confirming the columns in the view:

```
各ヒットの配列の生物名と、定義行（株や分離株の名前）を付けてください。
```

For the protein file:

```
4C217A5G016-Alignment.txt を開いてください。
```

After confirming the columns in the view:

```
各ヒットのタンパク質の注釈（GO 用語と機能の説明）と、立体構造があるかどうかを付けてください。注釈が得られなかったヒットは件数と理由を教えてください。
```

The prompt names GO terms: asked only for 「注釈」 in Claude Desktop
(2026-12-16), Claude chose `uniprot_function` (reviewed entries only,
1 of 29) and then looked the hits up with other tools. `list_recipes` and
the plan status of `uniprot_function` now point to `uniprot_go_terms`,
which has terms for all 29.
