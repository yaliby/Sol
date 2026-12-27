import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { findBrowser, freePort, launch, newPage } from './browser.mjs';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');
const root = new URL('..', import.meta.url).pathname;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sol-mcp-test-'));
const bin = path.join(home, 'bin');
fs.mkdirSync(bin);
const fixture = path.join(home, 'definition.json');
const off = path.join(home, 'off.json');
const released = path.join(home, 'release-child');
const port = freePort();
const secure = fs.existsSync(path.join(root, 'certs/cert.pem'));
const base = `${secure ? 'https' : 'http'}://127.0.0.1:${port}`;
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('--no-session-persistence --safe-mode'); process.exit(0); }
if (!args.includes('stream-json')) process.exit(0);
const index = args.indexOf('--mcp-config');
const config = index === -1 ? {} : JSON.parse(args[index + 1].startsWith('{') ? args[index + 1] : fs.readFileSync(args[index + 1], 'utf8'));
if (config.mcpServers?.Sol) fs.writeFileSync(${JSON.stringify(fixture)}, JSON.stringify(config.mcpServers.Sol));
else fs.writeFileSync(${JSON.stringify(off)}, JSON.stringify(config));
const send = (event) => console.log(JSON.stringify(event));
const session_id = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'session-' + process.pid;
send({ type: 'system', subtype: 'init', session_id });
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'user') return;
  send({ type: 'user', isReplay: true, message: msg.message });
  const answer = () => {
    const text = 'reply: ' + msg.message.content;
    send({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    send({ type: 'result', subtype: 'success', session_id, result: text });
  };
  if (msg.message.content === 'headless') {
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(released)})) return;
      clearInterval(timer);
      answer();
    }, 25);
  } else setTimeout(answer, 75);
});
`, { mode: 0o755 });
for (const name of ['codex', 'agy']) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'cursor-agent'), `#!${process.execPath}\n` + String.raw`
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
if (!process.argv.includes('--print')) process.exit(0);

const config = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.cursor', 'mcp.json'), 'utf8'));
const sol = config.mcpServers.Sol;
const send = (event) => console.log(JSON.stringify(event));
process.stdin.resume();
process.stdin.on('end', async () => {
  send({ type: 'system', subtype: 'init', session_id: 'cursor-smoke' });
  if (!sol) {
    send({ type: 'result', subtype: 'success', result: 'Sol disabled' });
    return;
  }
  const child = spawn(sol.command, sol.args, { env: { ...process.env, ...sol.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const replies = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const rpc = async (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const msg = JSON.parse((await replies.next()).value);
    if (msg.id !== id || msg.error || msg.result?.isError) throw new Error('Sol call failed: ' + method);
    return msg.result;
  };
  const call = async (name, args) => JSON.parse((await rpc('tools/call', { name, arguments: args })).content[0].text);
  try {
    await rpc('initialize', { protocolVersion: '2025-11-25' });
    await call('create_chat', { title: 'Created via Cursor MCP' });
    const tabs = await call('browsers', {});
    const browserId = tabs.find((tab) => tab.page === '/')?.id;
    if (browserId) await call('browser', { browserId, action: 'fill', selector: '#input', value: 'draft via Cursor MCP' });
    send({ type: 'result', subtype: 'success', result: 'Cursor used Sol MCP' });
  } catch (err) {
    send({ type: 'result', subtype: 'error', is_error: true, result: err.message });
  } finally {
    child.stdin.end();
  }
});
`, { mode: 0o755 });

const srv = spawn(process.execPath, ['server.js'], {
  cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, HOME: home, PATH: bin + path.delimiter + process.env.PATH, CODEX_BIN: path.join(bin, 'codex'),
    PORT: String(port), REMOTE_PORT: String(port + 1), OMNIROUTE_BASE_URL: '', LOCAL_BASE_URL: '',
    CCR_GATEWAY_URL: '', GEMINI_API_KEY: '', GOOGLE_API_KEY: '',
  },
});
let output = '';
srv.stdout.on('data', (chunk) => { output += chunk; });
srv.stderr.on('data', (chunk) => { output += chunk; });

async function waitFor(fn, description) {
  for (let i = 0; i < 250; i++) {
    const result = await fn();
    if (result) return result;
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${description}\n${output.slice(-1200)}`);
}

let ws, cursorWs, adapter, browser, page, stats;
try {
  const names = await waitFor(async () => {
    try { return await (await fetch(base + '/api/mcp/names')).json(); } catch { return null; }
  }, 'server');
  assert.equal(names.names[0], 'Sol');

  const put = await fetch(base + '/api/conversations/parent', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Owner', cwd: home, messages: [], mcp: ['Sol'] }),
  });
  assert.equal(put.status, 200);
  ws = new WebSocket(base.replace(/^http/, 'ws'), { rejectUnauthorized: false });
  const frames = [];
  ws.on('message', (raw) => frames.push(JSON.parse(String(raw))));
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'subscribe', conversationId: 'parent' }));
  await waitFor(() => frames.some((f) => f.kind === 'sync'), 'chat subscription');
  ws.send(JSON.stringify({ type: 'user', text: 'owner', cwd: home, mcp: [] }));
  await waitFor(() => fs.existsSync(off) && frames.some((f) => f.kind === 'busy' && !f.running), 'first turn');
  assert.deepEqual(JSON.parse(fs.readFileSync(off)).mcpServers, {});
  ws.send(JSON.stringify({ type: 'user', text: 'enable Sol', cwd: home, mcp: ['Sol'] }));
  await waitFor(() => fs.existsSync(fixture), 'selected MCP definition');

  const definition = JSON.parse(fs.readFileSync(fixture));
  const endpoint = `http://127.0.0.1:${definition.env.SOL_MCP_PORT}`;
  const unauthenticated = await fetch(endpoint + '/mcp', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(unauthenticated.status, 403);
  assert.equal((await fetch(endpoint + '/api/store', {
    headers: { Authorization: 'Bearer ' + definition.env.SOL_MCP_TOKEN },
  })).status, 403);
  assert.equal((await fetch(endpoint + '/mcp', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, Authorization: 'Bearer ' + definition.env.SOL_MCP_TOKEN }, body: '{}',
  })).status, 403);

  adapter = spawn(definition.command, definition.args, { env: { ...process.env, ...definition.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const answers = new Map();
  readline.createInterface({ input: adapter.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    answers.get(msg.id)?.(msg);
  });
  let rpcId = 0;
  async function rpc(method, params) {
    const id = ++rpcId;
    const value = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { answers.delete(id); reject(new Error('MCP timed out: ' + method)); }, 10000);
      answers.set(id, (answer) => { clearTimeout(timeout); answers.delete(id); resolve(answer); });
      adapter.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    assert.equal(value.error, undefined, JSON.stringify(value.error));
    return value.result;
  }
  async function call(name, args = {}, expectError = false) {
    const result = await rpc('tools/call', { name, arguments: args });
    const data = JSON.parse(result.content[0].text);
    assert.equal(Boolean(result.isError), expectError, JSON.stringify(data).slice(0, 400));
    return data;
  }

  assert.equal((await rpc('initialize', { protocolVersion: '2025-11-25' })).serverInfo.name, 'Sol');
  assert.ok((await rpc('tools/list')).tools.some((tool) => tool.name === 'watch_turn'));
  const guide = await call('discover');
  assert.equal(guide.originConversationId, 'parent');
  for (const route of ['/api/store', '/api/procs', '/api/stats', '/api/settings', '/api/schedules', '/api/router/table', '/api/mcp']) {
    assert.ok(guide.routes.some((item) => item.path === route), route);
  }
  assert.ok(guide.conversationActions.includes('duet_start'));
  assert.equal((await call('api', { method: 'GET', path: '/api/store' })).data.conversations[0].id, 'parent');
  await call('api', { method: 'POST', path: '/api/restart' }, true);
  await call('api', { method: 'POST', path: '/api/server-lifecycle/decision' }, true);
  await call('api', { method: 'GET', path: '/api/../api/store' }, true);

  const chat = await call('create_chat', { title: 'Headless child', cwd: home });
  assert.ok((await call('chats')).chats.some((c) => c.id === chat.id));
  const child = await call('send_message', { conversationId: chat.id, text: 'headless', watch: true });
  const second = await call('send_message', { conversationId: chat.id, text: 'queued', watch: true });
  assert.equal(second.queued, true);
  const cancelled = await call('notifications');
  const queue = (await call('read_chat', { conversationId: chat.id })).queue;
  await call('conversation_action', { conversationId: chat.id, action: 'queue_remove', data: { id: queue[0].id } });
  fs.writeFileSync(released, '');
  const notices = await call('notifications', { after: cancelled.next, waitMs: 5000 });
  assert.equal(notices.notices.find((n) => n.messageId === second.messageId)?.status, 'cancelled');
  const completion = await waitFor(async () => {
    const result = await call('notifications', { waitMs: 1000 });
    return result.notices.find((n) => n.messageId === child.messageId);
  }, 'headless completion');
  assert.equal(completion.status, 'finished');
  const events = await call('events', { conversationId: chat.id });
  assert.ok(events.frames.some((frame) => frame.kind === 'user_msg' && frame.nonce === child.messageId));
  const stored = await waitFor(async () => {
    const r = await fetch(base + '/api/conversations/' + chat.id);
    const c = (await r.json()).conversation;
    return c?.messages.length && c;
  }, 'durable transcript');
  assert.equal(stored.messages[1].blocks[0].text, 'reply: headless');
  const persisted = path.join(home, '.claude', 'sol', 'conversations', chat.id + '.json');
  await waitFor(() => JSON.parse(fs.readFileSync(persisted, 'utf8')).messages.length === 2, 'transcript on disk');

  const headless = await call('read_chat', { conversationId: chat.id });
  assert.equal(headless.messages.length, 2);
  await call('conversation_action', { conversationId: chat.id, action: 'ui', data: { field: 'draft', value: 'shared draft' } });
  assert.equal((await call('read_chat', { conversationId: chat.id })).conversation.draft, 'shared draft');

  const awakened = await call('send_message', { conversationId: chat.id, text: 'wake the owner', wake: true });
  await waitFor(() => frames.some((f) => f.kind === 'user_msg' && f.text.includes(awakened.messageId)), 'wake-up message');
  const notificationState = path.join(home, '.claude', 'sol', 'sol-mcp-events.json');
  await waitFor(() => fs.existsSync(notificationState) && fs.readFileSync(notificationState, 'utf8').includes(awakened.messageId), 'durable notice');

  if (findBrowser()) {
    browser = await launch();
    page = await newPage(browser);
    stats = await newPage(browser);
    await page.goto(base);
    await stats.goto(base + '/stats.html');
    const tabs = await waitFor(async () => {
      const tabs = await call('browsers');
      return ['/', '/stats.html'].every((path) => tabs.some((tab) => tab.page === path)) && tabs;
    }, 'two browser tabs');
    const browserId = tabs.find((tab) => tab.page === '/').id;
    await page.waitFor('storeReady');
    const controls = await call('browser', { browserId, action: 'inspect', selector: '#input' });
    assert.ok(controls.controls.some((item) => item.selector === '#input'));
    await call('browser', { browserId, action: 'fill', selector: '#input', value: 'draft via MCP' });
    assert.equal(await page.eval('document.getElementById("input").value'), 'draft via MCP');
    cursorWs = new WebSocket(base.replace(/^http/, 'ws'), { rejectUnauthorized: false });
    const cursorFrames = [];
    cursorWs.on('message', (raw) => cursorFrames.push(JSON.parse(String(raw))));
    await once(cursorWs, 'open');
    cursorWs.send(JSON.stringify({ type: 'subscribe', conversationId: 'cursor-owner' }));
    await waitFor(() => cursorFrames.some((f) => f.kind === 'sync'), 'Cursor subscription');
    const cursorTurn = async (mcp) => {
      cursorFrames.length = 0;
      cursorWs.send(JSON.stringify({ type: 'user', text: 'MCP smoke', cwd: home, model: 'cursor/auto', mcp }));
      const frame = await waitFor(() => cursorFrames.find((f) => f.kind === 'event' && f.evt.type === 'result'), 'Cursor turn');
      return frame.evt.result;
    };
    assert.equal(await cursorTurn([]), 'Sol disabled');
    assert.equal(await cursorTurn(['Sol']), 'Cursor used Sol MCP');
    assert.ok((await call('chats')).chats.some((chat) => chat.title === 'Created via Cursor MCP'));
    assert.equal(await page.eval('document.getElementById("input").value'), 'draft via Cursor MCP');
    const statsControls = await call('browser', { browserId: tabs.find((tab) => tab.page === '/stats.html').id, action: 'inspect' });
    assert.equal(statsControls.page, '/stats.html');
    const approval = await call('request_server_action', { action: 'shutdown', reason: 'Isolated test only' });
    assert.equal(approval.status, 'pending');
    assert.equal((await fetch(base + '/api/server-lifecycle/decision', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: approval.requestId, approved: true }),
    })).status, 404);
    await page.waitFor('!document.getElementById("dialog").classList.contains("hidden")');
    await call('browser', { browserId, action: 'click', selector: '#dialogOk' });
    assert.equal(await page.eval('document.getElementById("dialog").classList.contains("hidden")'), false);
    assert.equal(srv.exitCode, null);
    await page.click('#dialogOk');
    await waitFor(() => srv.exitCode === 0, 'explicitly approved shutdown');
  }
  console.log('Sol MCP selection, authenticated tools, headless persistence, notifications, and lifecycle gate passed.');
} finally {
  if (adapter && adapter.exitCode === null) { adapter.stdin.end(); adapter.kill(); }
  ws?.terminate();
  cursorWs?.terminate();
  await stats?.close().catch(() => {});
  await page?.close().catch(() => {});
  await browser?.close().catch(() => {});
  if (srv.exitCode === null) { const exited = once(srv, 'exit'); srv.kill(); await exited; }
  fs.rmSync(home, { recursive: true, force: true });
}
