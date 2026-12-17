#!/usr/bin/env node
// Ported from togobench v0.1.0 (MIT): src/index.ts
/**
 * TogoBridge MCP server entry point.
 *
 * Starts an stdio-based MCP server, registers all tools, and stays alive
 * until the parent process closes the input stream.
 *
 * Logging note: the stdio MCP transport uses stdout for JSON-RPC frames.
 * Anything written to stdout that is NOT a JSON-RPC frame will break the
 * client. Send diagnostics to stderr (`console.error`); Claude Desktop
 * captures stderr into ~/Library/Logs/Claude/mcp-server-<Name>.log.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { registerAllTools } from './tools/index.js';
import { SERVER_INSTRUCTIONS_JA } from './tools/messages.js';
import { VERSION } from './version.js';
import { expandWorkspacePath, getInboxDir } from './workspace.js';

// stdout carries JSON-RPC. Dependencies that call console.log (DuckDB-WASM's
// Node runtime logs file errors that way) would corrupt it: send to stderr.
console.log = console.error;

// Surface anything that would otherwise vanish silently. Without these,
// a thrown error during initialize handling can kill the process with no
// trace (Claude Desktop only logs the bare "transport closed unexpectedly").
process.on('uncaughtException', (err) => {
  console.error('[TogoBridge] uncaughtException:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[TogoBridge] unhandledRejection:', reason);
});

async function main(): Promise<void> {
  console.error('[TogoBridge] startup begin');
  console.error(`[TogoBridge] version=${VERSION} node=${process.version} platform=${process.platform} arch=${process.arch}`);
  console.error(`[TogoBridge] cwd=${process.cwd()} workspace=${process.env['TOGOBRIDGE_WORKSPACE'] ?? '(unset)'}`);
  try {
    console.error(`[TogoBridge] workspace (expanded)=${expandWorkspacePath(process.env['TOGOBRIDGE_WORKSPACE'])}`);
  } catch (e) {
    console.error(`[TogoBridge] workspace setting: ${(e as Error).message}`);
  }

  const server = new McpServer(
    {
      name: 'togobridge',
      version: VERSION,
    },
    { instructions: SERVER_INSTRUCTIONS_JA },
  );
  console.error('[TogoBridge] server constructed');

  registerAllTools(server);
  console.error('[TogoBridge] tools registered');

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[TogoBridge] transport connected; awaiting messages');
  // So the user finds the folder right after installing (not fatal).
  getInboxDir().catch((e: unknown) => console.error(`[TogoBridge] inbox: ${(e as Error).message}`));

  // Every write is published as a snapshot generation when it happens
  // (src/db/store.ts), so there is nothing to flush on exit.
  const shutdown = () => process.exit(0);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[TogoBridge] server failed to start:', err);
  process.exit(1);
});
