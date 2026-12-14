# TogoBridge

Claude Desktop extension: join your own Excel/CSV tables with public
life-science databases, locally.

TogoBridge is a local MCP server, distributed as an MCPB bundle. It reads
a researcher's own Excel/CSV table on their computer, fetches public
attributes (RDF Portal, TogoVar, TogoID, HGNC) after the user confirms
what will be sent, joins them locally in DuckDB, and returns only short
summaries to the model.

To try example 1 (compound screen → ChEMBL IC50) without installing the
extension, there is a skill version, `togobridge-lite.skill`, on the
[releases page](https://github.com/dbcls/togobridge/releases). It uses the
TogoMCP connector and Claude's code execution, so the table goes to
Anthropic's cloud: use it with sample or published data only
([docs/specs.md §5.6](docs/specs.md)).

Trial version under development for DBCLS (delivery 2027-03-19).
Design: [docs/specs.md](docs/specs.md). Contributor guide: [CLAUDE.md](CLAUDE.md).

## Development

```bash
npm ci
npm test
npm run pack      # → togobridge.mcpb
npm run pack:skill  # → togobridge-lite.skill
```

## Licence

MIT, copyright Database Center for Life Science (DBCLS); see
[LICENSE](LICENSE). Code ported from the TogoBench prototype keeps its own
MIT notice; see [third_party/](third_party/).
