'use strict';

// Stdio is used for all providers. The capability token and the loopback port
// are injected by Sol for a specific conversation when its MCP checkbox is on.
const http = require('node:http');
const readline = require('node:readline');

const port = Number(process.env.SOL_MCP_PORT);
const token = process.env.SOL_MCP_TOKEN;
if (!Number.isInteger(port) || !token) {
  console.error('Sol MCP must be launched by Sol');
  process.exit(1);
}

const pending = new Map();
const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
lines.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); }
  catch { write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }); return; }
  if (msg?.method === 'notifications/cancelled') {
    pending.get(msg.params?.requestId)?.destroy();
    return;
  }
  if (!msg || !Object.hasOwn(msg, 'id')) return;
  const request = http.request({
    hostname: '127.0.0.1', port, path: '/mcp', method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(line) },
  }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => {
      try {
        if (res.statusCode !== 200) throw new Error('Sol returned HTTP ' + res.statusCode);
        write(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message } });
      }
    });
    res.on('error', () => {});
  });
  pending.set(msg.id, request);
  request.on('error', (err) => {
    if (!request.destroyed || err.code !== 'ECONNRESET') {
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message } });
    }
  });
  request.on('close', () => pending.delete(msg.id));
  request.setTimeout(65000, () => request.destroy(new Error('Sol MCP request timed out')));
  request.end(line);
});
lines.on('close', () => { for (const req of pending.values()) req.destroy(); });
