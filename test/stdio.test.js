'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { startFake, EMAIL, PASSWORD } = require('./helpers/fake-dashboard');

test('the real stdio entrypoint serves tools against the fake dashboard', async () => {
  const fake = await startFake({ jobs: [{ id: 'a', type: 'post', status: 'queued', text: 'Queued via stdio', scheduledFor: '2030-10-05T09:00:00.000Z' }] });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xmcp-stdio-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(__dirname, '..', 'src', 'mcp.js')],
    env: { ...process.env, X_MCP_BACKEND: 'dashboard', X_MCP_DASHBOARD_URL: fake.url, X_MCP_DASHBOARD_EMAIL: EMAIL, X_MCP_DASHBOARD_PASSWORD: PASSWORD, X_MCP_DATA_DIR: dataDir },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'stdio-test', version: '0' });
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 55);
  const res = await client.callTool({ name: 'queue', arguments: {} });
  assert.match(res.content[0].text, /Queued via stdio/);
  const pre = await client.callTool({ name: 'post_all_queued', arguments: {} });
  assert.match(pre.content[0].text, /"preview"/);
  assert.equal(fake.mutating().length, 0);
  await client.close();
  await fake.close();
});
