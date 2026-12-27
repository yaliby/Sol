// Crash an isolated Sol while two turns are live. --systemd also exercises the
// deployed cgroup layout and automatic restart on Linux.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import https from 'node:https';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const source = fileURLToPath(new URL('../', import.meta.url));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sol-recovery-'));
const unit = path.basename(scratch) + '.service';
const project = path.join(scratch, 'project');
const bin = path.join(scratch, 'bin');
const managed = process.argv.includes('--systemd');
const sockets = [];
let child;
async function freePort() {
  const listener = net.createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise((r) => listener.close(r));
  return port;
}
const port = await freePort();
const url = 'https://127.0.0.1:' + port;
const env = { HOME: scratch, PATH: bin + ':' + path.dirname(process.execPath) + ':/usr/bin:/bin',
  PORT: String(port), REMOTE_PORT: String(await freePort()), RTL_HOST: '127.0.0.1',
  LOCAL_BASE_URL: 'http://127.0.0.1:1', OMNIROUTE_BASE_URL: 'http://127.0.0.1:1', CCR_GATEWAY_URL: 'http://127.0.0.1:1',
  SOL_WORKER_MEMORY_MAX: '268435456', SOL_WORKER_SWAP_MAX: '0' };
async function waitFor(check) {
  let last;
  for (let n = 0; n < 120; n++) {
    try { const value = await check(); if (value) return value; } catch (err) { last = err; }
    await sleep(75);
  }
  throw new Error('Timed out waiting for ' + check.toString().slice(0, 190), { cause: last });
}
function api(endpoint) {
  return new Promise((resolve, reject) => {
    https.get(url + endpoint, { rejectUnauthorized: false }, (res) => {
      let text = '';
      res.on('data', (b) => { text += b; });
      res.on('end', () => { try { resolve(JSON.parse(text)); } catch (err) { reject(err); } });
    }).on('error', reject);
  });
}
async function connect(id) {
  const ws = new WebSocket(url.replace('https:', 'wss:'), { rejectUnauthorized: false });
  sockets.push(ws);
  const frames = [];
  ws.on('message', (raw) => frames.push(JSON.parse(raw)));
  await once(ws, 'open');
  const send = (obj) => ws.send(JSON.stringify(obj));
  send({ type: 'subscribe', conversationId: id });
  await waitFor(() => frames.find((f) => f.kind === 'sync'));
  return { frames, send };
}
const logPath = path.join(scratch, 'calls');
const calls = () => fs.readFileSync(logPath, 'utf8').trim().split('\n').map(JSON.parse);
function start() {
  if (managed) {
    execFileSync('systemd-run', ['--user', '--quiet', '--collect', '--unit=' + unit, '-p', 'Delegate=memory',
      '-p', 'DelegateSubgroup=server', '-p', 'OOMPolicy=continue', '-p', 'Restart=always', '-p', 'RestartSec=0.2',
      '-p', 'RestartPreventExitStatus=78', '-p', 'KillMode=mixed', '--working-directory=' + project, '/usr/bin/env', '-i',
      ...Object.entries(env).map(([k,v]) => k + '=' + v), '/bin/bash', 'tools/service-start.sh']);
  } else child = spawn(process.execPath, ['server.js'], { cwd: project, env, stdio: 'ignore' });
}
try {
  fs.mkdirSync(bin); fs.mkdirSync(project);
  for (const name of fs.readdirSync(source).filter((x) => x.endsWith('.js'))) fs.copyFileSync(path.join(source,name),path.join(project,name));
  for (const name of ['lib','public','tools','node_modules']) fs.symlinkSync(path.join(source,name),path.join(project,name),'dir');
  fs.writeFileSync(path.join(bin,'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--help')) { console.log('--no-session-persistence --safe-mode'); process.exit(0); }
if (process.argv.includes('die')) process.exit(1);
const emit = (event) => console.log(JSON.stringify(event));
require('node:readline').createInterface({input:process.stdin}).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type !== 'user') return;
  const text = m.message.content;
  const resumed = text.startsWith('Continue the interrupted');
  const args = process.argv.slice(2);
  const group = process.platform === 'linux' ? fs.readFileSync('/proc/self/cgroup','utf8').trim() : '';
  fs.appendFileSync(process.env.HOME+'/calls',JSON.stringify({text,resumed,args,group})+'\\n');
  emit({type:'system',subtype:'init',session_id:args.includes('--resume') ? args[args.indexOf('--resume')+1] : 's-'+text});
  emit({type:'user',isReplay:true,message:m.message});
  if (text === 'memory limit') {
    const dir = '/sys/fs/cgroup' + group.split(':')[2];
    if (!dir.endsWith('/workers') || Number(fs.readFileSync(dir + '/memory.max','utf8')) !== 268435456 || fs.readFileSync(dir + '/memory.swap.max','utf8').trim() !== '0') process.exit(2);
    const blocks = [];
    for (let i=0; i<40; i++) blocks.push(Buffer.alloc(8 * 1024 * 1024, 1));
    process.exit(3);
  }
  if (text === 'uncertain') {
    emit({type:'assistant',message:{content:[{type:'tool_use',id:'tool-1',name:'Write',input:{file_path:'sample'}}]}});
  } else {
    emit({type:'assistant',message:{content:[{type:'text',text:resumed ? 'recovered answer' : 'saved prefix'}]}});
    if (resumed || text === 'queued') emit({type:'result',subtype:'success',result:'done'});
  }
});`,{mode:0o700});
  start();
  const before = await waitFor(async () => (await api('/api/restart/status')).boot);
  const safe = await connect('normal');
  const uncertain = await connect('uncertain');
  const anon = await connect('anon-test');
  for (const [ws,text] of [[safe,'original'],[uncertain,'uncertain'],[anon,'anonymous']]) {
    ws.send({type:'user',text,nonce:text,cwd:project,mcp:[]});
    await waitFor(() => ws.frames.some((f) => f.evt?.type === 'assistant'));
  }
  safe.send({type:'queue_add',text:'queued',cwd:project});
  await waitFor(() => safe.frames.some((f) => f.kind === 'queue' && f.items.length === 1));
  const journal = path.join(scratch,'.claude/sol/turn-journal');
  assert.deepEqual(fs.readdirSync(journal).filter((name) => name.endsWith('.jsonl')).sort(), ['normal.jsonl','uncertain.jsonl']);
  if (managed) {
    assert(calls().every((c) => c.group.endsWith('/workers')));
    execFileSync('systemctl',['--user','kill','--signal=SIGKILL','--kill-whom=main',unit]);
  } else {
    const closed = once(child, 'exit');
    child.kill('SIGKILL');
    await closed;
    // Last record torn in half, as can happen during an unclean shutdown.
    fs.appendFileSync(path.join(journal,'normal.jsonl'),'{"fra');
    start();
  }
  await waitFor(async () => { const b = (await api('/api/restart/status')).boot; return b && b !== before; });
  await waitFor(() => calls().some((c) => c.text === 'queued'));
  await waitFor(async () => {
    const c = (await api('/api/conversations/uncertain')).conversation;
    return c?.messages.some((m) => m.blocks?.some((b) => b.type === 'halt' && b.detail.includes('Write')));
  });
  const transcript = await waitFor(async () => {
    const c = (await api('/api/conversations/normal')).conversation;
    return c?.messages.some((m) => m.role === 'user' && m.text === 'queued') && c;
  });
  assert(transcript.messages.some((m) => m.blocks?.some((b) => b.text === 'recovered answer')));
  assert(transcript.messages.some((m) => m.blocks?.some((b) => b.text === 'saved prefix')));
  const log = calls();
  assert.equal(log.filter((c) => c.text === 'original').length,1);
  assert.equal(log.filter((c) => c.text === 'uncertain').length,1);
  assert.equal(log.filter((c) => c.text === 'queued').length,1);
  assert.equal(log.filter((c) => c.resumed).length,1);
  const recovered = log.find((c) => c.resumed);
  assert(recovered.args.includes('s-original') && recovered.text.includes('saved prefix'));
  assert.equal(transcript.messages.filter((m) => m.role === 'user' && m.text === 'original').length,1);
  if (managed) {
    const replay = await connect('normal');
    const after = (await api('/api/restart/status')).boot;
    const workerDir = '/sys/fs/cgroup' + log[0].group.split(':')[2];
    replay.send({type:'user',text:'memory limit',cwd:project});
    await waitFor(() => /^oom_kill [1-9]/m.test(fs.readFileSync(path.join(workerDir,'memory.events'),'utf8')));
    await waitFor(() => replay.frames.some((f) => f.kind === 'halt' && f.detail.includes('SIGKILL')));
    assert.equal((await api('/api/restart/status')).boot,after);
    console.log('Passed: a worker hit its 256 MiB test limit, the kernel killed it, and Sol kept the same boot ID');
  }
  // A CLI that dies before reading its prompt must not take Sol down (EPIPE).
  const dead = await connect('dies');
  const boot = (await api('/api/restart/status')).boot;
  dead.send({type:'user',text:'x'.repeat(1 << 20),model:'die',cwd:project,mcp:[]});
  await waitFor(() => dead.frames.some((f) => f.kind === 'busy' && f.running === false));
  assert.equal((await api('/api/restart/status')).boot, boot);
  console.log('Passed: hard crash, native resume, prior output, queue once, ambiguous tool paused, anonymous excluded' + (managed ? ', systemd restart and worker cgroup' : ', torn journal repaired'));
} finally {
  for (const ws of sockets) ws.terminate();
  if (managed) execFileSync('systemctl',['--user','stop',unit],{stdio:'ignore'});
  else if (child && child.exitCode === null && child.signalCode === null) { const end=once(child,'exit'); child.kill(); await end; }
  fs.rmSync(scratch,{recursive:true,force:true});
}
