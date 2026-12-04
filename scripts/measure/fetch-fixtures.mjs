// Fetch the public identifier lists the measurement tables are drawn from
// (docs/measurements.md). Run once; the output is committed so that runs are
// reproducible. Not part of the bundle (.mcpbignore: /scripts/).
//
//   node scripts/measure/fetch-fixtures.mjs
//
// - data/uniprot_human.tsv: reviewed human UniProt entries (accession, primary
//   gene symbol), from the UniProt REST API.
// - data/approved_drugs.txt: preferred names of ChEMBL molecules with
//   max_phase 4, from the ChEMBL REST API (ASCII names only).
import { writeFileSync } from 'node:fs';

const day = new Date().toLocaleDateString('sv-SE'); // local YYYY-MM-DD
const ua = { 'User-Agent': 'togobridge-measure/1 (+https://github.com/dbcls/togobridge)' };

async function text(url) {
  const r = await fetch(url, { headers: ua });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.text();
}

const up = await text('https://rest.uniprot.org/uniprotkb/stream?query=organism_id:9606+AND+reviewed:true&fields=accession,gene_primary&format=tsv');
const rows = up.trim().split('\n').slice(1).map((l) => l.split('\t')).filter(([a, g]) => a && g && /^[A-Za-z0-9-]+$/.test(g));
rows.sort((x, y) => (x[0] < y[0] ? -1 : 1));
writeFileSync(new URL('./data/uniprot_human.tsv', import.meta.url), `# UniProt REST, organism_id:9606 reviewed:true, ${day}\naccession\tgene\n${rows.map((r) => r.join('\t')).join('\n')}\n`);
console.error(`uniprot_human.tsv: ${rows.length}`);

const names = new Set();
for (let offset = 0; ; offset += 1000) {
  const j = JSON.parse(await text(`https://www.ebi.ac.uk/chembl/api/data/molecule.json?max_phase=4&only=pref_name&limit=1000&offset=${offset}`));
  for (const m of j.molecules) if (m.pref_name && /^[A-Za-z0-9 .,+()\[\]-]{2,100}$/.test(m.pref_name)) names.add(m.pref_name);
  if (!j.page_meta.next) break;
}
const list = [...names].sort();
writeFileSync(new URL('./data/approved_drugs.txt', import.meta.url), `# ChEMBL REST, molecule max_phase=4, pref_name, ${day}\n${list.join('\n')}\n`);
console.error(`approved_drugs.txt: ${list.length}`);
