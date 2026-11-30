#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { orbitProjectServer } from './orbit-project-tools.js';

const grant = process.env.ORBIT_PROJECT_MCP_TOKEN;
if (!grant || grant.length > 4096 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(grant)) {
  console.error('Orbit must supply a valid project grant before starting Nexode MCP.');
  process.exit(1);
}

await orbitProjectServer(grant).connect(new StdioServerTransport());
