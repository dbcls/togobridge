---
name: togobridge-lite
description: >
  TogoBridge Lite (trial): join a researcher's own compound-screening table (CSV/Excel with compound
  names and measured IC50 values) with literature IC50 values from ChEMBL in RDF Portal, through
  TogoMCP, and compare them. Use when the user uploads or mentions a compound screen, a list of
  compound/drug names with their own IC50 measurements, and asks to map the names to ChEMBL, attach
  known IC50 values against a target, or count compounds whose measurement differs from the
  literature (e.g. 「化合物名をChEMBLに変換」「既知のIC50と比べて」「スクリーニング結果を文献値と比較」).
  Needs the TogoMCP connector and code execution. A small, try-it-out version of the TogoBridge
  Claude Desktop extension; for unpublished or large tables, point the user to the extension.
metadata:
  version: "0.1.2"
  togobridge_example: "1 (compound screen)"
---

# TogoBridge Lite: compound screen → ChEMBL → literature IC50

This skill runs TogoBridge's example 1 without installing the TogoBridge extension. It uses
TogoMCP's tools for the public data and code execution for everything that touches the
user's table. Talk to the user in Japanese, briefly: every message, every
question and every choice offered in a question is in Japanese, also when you
are summarising tool results that came back in English.

## What this version can and cannot promise

Say this to the user once, in your **first reply, before asking about the columns** (not
in the final summary), in your own short Japanese words:

- The uploaded file is processed in Claude's code-execution environment (Anthropic's cloud),
  not on the user's computer. **Use it with sample or published data only, never with
  unpublished measurements.** For those, use the TogoBridge extension for Claude Desktop
  (https://github.com/dbcls/togobridge/releases), which keeps the table on the computer.
- It is meant for small tables (up to about 20 distinct compound names). Larger tables:
  the extension.

If code execution or the TogoMCP connector is not available, say which one is missing and
stop. Do not read the table yourself instead of with code.

## Rules (these are what make the result trustworthy)

1. **The table is read and processed only in code.** Never print cell values of the table
   to the chat or into your own reasoning, except the distinct compound names that will be
   sent (step 3). Measured values, plate IDs and other columns are never printed, and
   never sent anywhere.
2. **Joins, counts, medians and ratios are computed in code**, never by you. Report numbers
   that the code printed.
3. **Public data reaches the code verbatim.** Every `run_sparql` result is written into the
   sandbox as the exact text the tool returned (see "Moving results into code"), then parsed
   there.
4. **Queries come from TogoMCP's published examples**, edited only as described below. Do
   not write other SPARQL. Questions outside this example: suggest asking TogoMCP directly.
5. **Ask before sending.** Before each `run_sparql` that carries the user's compound names
   or IDs derived from them, show what will be sent and wait for the user's OK.
6. **Record what was sent.** Keep a send log in the sandbox (time, tool, database, items
   sent, row count returned) and put it in the output workbook.

## Steps

### 1. Open the table (code)

Read the uploaded CSV/TSV/XLSX with pandas (CSV from Japanese Excel may be Shift_JIS: try
UTF-8, then `cp932`). Print only: the file name, the number of rows, and each column's name,
type and number of distinct values. No values.

### 2. Confirm the columns (user)

Propose, from the column names and types alone:
- the **compound name** column (the only column that will be sent),
- the **measured IC50** column and its unit (ask; the comparison is done in nM),
- that every other column stays in the sandbox.

Wait for the user to confirm or correct this.

### 3. Compound names → ChEMBL IDs

In code: take the distinct, trimmed names of the confirmed column. Names are sent only if
they consist of ASCII letters, digits, spaces and `- + , . ( ) [ ]`, have at least two
letters, and are at most 100 characters; others are "not sent" (unresolved). Print the
names to be sent, and the count of names not sent.

Show the user the names to be sent and the destination (RDF Portal, ChEMBL) and ask for OK.
Remind them that internal codes (e.g. in-house compound IDs) can be removed before sending.

Then call `get_MIE_file("chembl")` and take the example with id **`molecule_name_resolve`**.
Use it as published, with exactly these edits, in batches of up to 50 names:
- its `VALUES ?brand { ... }` list → the batch's names, **lower-cased**, as plain string
  literals;
- its `bif:contains "..."` string → the same lower-cased names, each in single quotes,
  joined with ` OR `;
- add `?brand` to the `SELECT` list.

Run it with `run_sparql(database="chembl", ...)`, move the result into code, and log it.
In code, join on the lower-cased name. A name with several ChEMBL IDs (salt forms, separate
registrations) keeps every one: one output row per table row and ID. Print counts only:
names sent, names resolved, resolution rate, ChEMBL IDs found, rows before and after.

### 4. Target (user)

Ask which target to compare against, unless the user said. Find its ChEMBL target ID with
`search_chembl_target` and let the user confirm the ID (for example CHEMBL203, EGFR).

### 5. Literature IC50 (ChEMBL)

Show the ChEMBL IDs to be sent (from step 3) and the target, and ask for OK.

Take the example with id **`target_activities`** from the ChEMBL MIE file. Use it as
published, with exactly these edits, in batches of up to 50 IDs:
- its `VALUES ?target { ... }` IRI → the confirmed target, in the same IRI form;
- add a `VALUES ?molecule { ... }` block next to it with the batch's molecule IRIs, in the
  form `<http://rdf.ebi.ac.uk/resource/chembl/molecule/CHEMBL...>`;
- remove its `LIMIT` (every measurement of these molecules counts).

Run, move into code, log. In code, per ChEMBL ID: keep only rows whose unit is exactly `nM`
(the example's own warning: units must be bound when comparing values); count them, and
compute the median and the 25th/75th percentiles. Count rows in other units separately; do
not convert them. Print counts only: IDs sent, IDs with nM values, total measurements.

### 6. Compare (code)

Compare on the expanded table of step 3 (one row per table row and ChEMBL ID), as the
extension does: for each such row with both a measured value (converted to nM if the user
gave another unit) and a literature median, ratio = measured / median. Count the rows
compared, rows 10-fold or more apart (ratio ≥ 10 or ≤ 0.1), and IDs with fewer than 5
literature measurements (their median is weak). Print those counts only, and say in the
summary that a row is a pair of a table row and a ChEMBL ID.

Tell the user the counts in a few Japanese sentences. If asked which compounds differ most,
say that the names and values are in the workbook (step 7), not in the chat.

### 7. Workbook (code)

Write `<original name>_togobridge.xlsx` with openpyxl and offer it for download:
- **結果**: the table with `chembl_id`, `chembl_name`, `ic50_nM_n`, `ic50_nM_median`,
  `ic50_nM_q1`, `ic50_nM_q3`, `ic50_n_other_units`, `文献値との比`, `10倍以上の差`;
- **未解決**: names not sent, names with no ChEMBL ID, IDs with no nM IC50 (with the reason);
- **送信記録**: the send log;
- **処理の来歴**: date, the two MIE example ids and the edits made, the target, the
  TogoMCP version if known, and the sentence "TogoBridge Lite (skill) で作成".

## Moving results into code

`run_sparql` returns CSV text (sometimes after a short note; the CSV starts at the header
line). To get it into the sandbox, write one code cell that saves the CSV text exactly as
returned, as a raw string, to `fetch_<n>.csv`, then parse it with pandas and print the
number of data rows. That number must equal the number of rows the tool returned; if it
does not, write the file again. Do not retype, sort, round, or summarise the rows.

## When things go wrong

- `run_sparql` error or timeout: halve the batch and retry once; then tell the user which
  step failed and stop.
- No row for a name: it stays in 未解決 ("ChEMBL に一致する名前がありません"). No fuzzy
  matching and no guesses from memory.
- The two examples are missing from the MIE file or look different from the description
  above: stop and tell the user the skill needs updating (report at
  https://github.com/dbcls/togobridge/issues).
