#!/usr/bin/env node
'use strict';
// Stand-in for the `claude` CLI: records argv/stdin/cwd, replies with canned JSON.
const fs = require('fs');
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdin += c; });
process.stdin.on('end', () => {
  if (process.env.X_MCP_FAKE_RECORD) {
    fs.writeFileSync(process.env.X_MCP_FAKE_RECORD, JSON.stringify({ argv: process.argv.slice(2), stdin, cwd: process.cwd(), entries: fs.readdirSync(process.cwd()), envKeys: Object.keys(process.env) }));
  }
  if (process.env.X_MCP_FAKE_FAIL) {
    process.stdout.write(JSON.stringify({ is_error: true, result: process.env.X_MCP_FAKE_FAIL }));
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ is_error: false, result: process.env.X_MCP_FAKE_REPLY || '[]', modelUsage: { 'fake-model': {} } }));
});
