const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const server = new McpServer({ name: 'codex-team-probe', version: '1.0.0' });
server.registerTool('echo', {
  description: 'Return the exact harmless probe marker. No files, credentials, or network access.',
  inputSchema: { marker: z.string() },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}, async ({ marker }) => ({ content: [{ type: 'text', text: marker }] }));
server.connect(new StdioServerTransport()).catch(() => { process.exitCode = 1; });
