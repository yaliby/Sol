#!/usr/bin/env node
/** Inject a user message into a Sol conversation over localhost WSS. */
import WebSocket from 'ws';
import fs from 'fs';
import path from 'path';
import os from 'os';

const convId = process.argv[2];
const text = process.argv.slice(3).join(' ');
if (!convId || !text) {
  console.error('Usage: sol-inject-user.mjs <convId> <text…>');
  process.exit(2);
}
const store = path.join(os.homedir(), '.claude/sol/conversations', convId + '.json');
const conv = JSON.parse(fs.readFileSync(store, 'utf8'));
const model = process.env.SOL_MODEL || conv.model || 'claude-sonnet-5-5';
const effort = process.env.SOL_EFFORT || conv.effort || 'high';
const cwd = conv.cwd || '';
const resume = conv.sessionId || '';
const perm = conv.permissionMode || 'god';

const ws = new WebSocket('wss://localhost:4173', {
  rejectUnauthorized: false,
  headers: { Host: 'localhost:4173', Origin: 'https://localhost:4173' },
});
let done = false;
const fail = (e) => { console.error(e); process.exit(1); };
ws.on('error', fail);
ws.on('open', () => {
  ws.send(JSON.stringify({ type: 'subscribe', conversationId: convId, sinceSeq: 0 }));
});
ws.on('message', (raw) => {
  const j = JSON.parse(raw.toString());
  if (j.kind === 'sync' && j.convId === convId && !done) {
    done = true;
    if (j.running) { console.error('turn already running'); ws.close(); process.exit(3); }
    ws.send(JSON.stringify({
      type: 'user',
      text,
      images: [],
      atts: [],
      nonce: 'bridge-' + Date.now().toString(36),
      conversationId: convId,
      resumeSessionId: resume,
      cwd,
      model,
      effort,
      permissionMode: perm,
    }));
    console.log(JSON.stringify({ ok: true, convId, model, cwd }));
    setTimeout(() => { ws.close(); process.exit(0); }, 400);
  }
});
setTimeout(() => fail('timeout'), 8000);
