#!/usr/bin/env node
// `nexode-mcp` starts the stdio MCP server; `nexode-mcp github` connects the local GitHub CLI
// account to Nexode and exits, with no API key (see github-login.ts).
if (process.argv[2] === 'github') {
  const { githubCommand } = await import('./github-login.js');
  // exitCode rather than exit(), so open HTTP sockets close before Node leaves.
  process.exitCode = await githubCommand();
} else {
  await import('./server.js');
}
