'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { atomicWriteSync } = require('./atomic-write');

const NAME = 'Sol';
const MAX_CHUNK = 64 * 1024;
const WAIT_MS = 25000;
const APPROVAL_MS = 5 * 60 * 1000;
const MAX_REQUEST = 64 * 1024 * 1024;
const PRIVATE_PATH = /^\/api\/(?:restart$|server-lifecycle(?:\/|$))/i;
const secret = () => crypto.randomBytes(32).toString('hex');
const obj = { type: 'object' };
const str = { type: 'string' };
const int = { type: 'integer' };
const bool = { type: 'boolean' };
const action = (values) => ({ type: 'string', enum: values });
const tool = (name, description, properties = {}, required = []) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
});
const API_FIELDS = {
  'GET /api/search': { query: ['q'] },
  'GET /api/sessions': { query: ['cwd', 'agent'] },
  'GET /api/session-tail': { query: ['sessionId', 'cwd', 'agent'] },
  'GET /api/files': { query: ['cwd', 'q'] },
  'GET /api/commands': { query: ['cwd', 'agent'] },
  'GET /api/mcp/names': { query: ['cwd'] },
  'GET /api/logs': { query: ['n', 'grep'] },
  'GET /api/turn-state': { query: ['convId'] },
  'PUT /api/conversations/:id': { body: ['baseRev', 'fromIndex', 'seenSeq', 'title', 'messages', 'cwd', 'draft', 'model', 'effort', 'permissionMode', 'mcp'] },
  'PUT /api/settings': { body: ['settings', 'history', 'activeId'] },
  'PUT /api/local': { body: ['baseUrl', 'apiKey', 'timeoutMs', 'extras'] },
  'POST /api/upload': { body: ['name', 'dataUrl', 'file'] },
  'POST /api/permission-answer': { body: ['convId', 'requestId', 'decision'] },
  'POST /api/procs/signal': { body: ['convId', 'pid', 'action'] },
  'POST /api/schedules/cancel': { body: ['convId', 'id'] },
  'POST /api/schedules/run-now': { body: ['convId', 'id'] },
  'POST /api/schedules/update': { body: ['convId', 'id', 'patch'] },
  'POST /api/schedules/clear-history': { body: ['convId'] },
  'POST /api/mcp': { body: ['name', 'type', 'command', 'args', 'url', 'agents'] },
  'POST /api/mcp/remove': { body: ['name', 'agent'] },
};
const tools = [
  tool('discover', 'Discover all Sol HTTP routes and conversation actions. Start here for settings, schedules, models, files, device linking, MCP management, permissions, Duet, Router, statistics and diagnostics.'),
  tool('api', 'Call a Sol API route from discover. Supply path parameters, query and JSON body separately. Results larger than 64 KiB are paged by byte offset. Binary results use base64.', {
    method: action(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']), path: str, query: obj, body: obj, offset: int,
  }, ['method', 'path']),
  tool('chats', 'List every saved Sol conversation and live conversation you can monitor. Start with this to find conversation IDs.', {
    query: str, offset: int, limit: int,
  }),
  tool('read_chat', 'Read a conversation with paginated history, current turn state, pending permissions, schedules and the event cursor. Use messageIndex and byteOffset to retrieve a large message in chunks.', {
    conversationId: str, offset: int, limit: int, messageIndex: int, byteOffset: int,
  }, ['conversationId']),
  tool('create_chat', 'Create a Sol conversation visible in the sidebar on all devices. Pass resumeSessionId and sessionAgent to open an existing CLI session, or anonymous:true for a memory-only session.', {
    title: str, cwd: str, model: str, effort: str, permissionMode: str,
    mcp: { type: 'array', items: str }, resumeSessionId: str, sessionAgent: str, anonymous: bool,
  }),
  tool('send_message', 'Send or queue a message in a Sol conversation using its saved model, directory, permissions and MCP selection unless overridden. Returns the message ID. With watch:true a completion notice is kept for this agent; with wake:true Sol also sends a new turn to this agent when the target completes.', {
    conversationId: str, text: str, options: obj, watch: bool, wake: bool,
  }, ['conversationId', 'text']),
  tool('conversation_action', 'Send a Sol conversation action from discover. Use action-specific fields in data, such as requestId and decision for permission, cfg for Duet or Router, id for queue removal, or browserId for claim_primary.', {
    conversationId: str, action: str, data: obj,
  }, ['conversationId', 'action']),
  tool('events', 'Read or long-poll the live Sol event log from afterSeq. Get the next cursor from the response. Use waitMs up to 25000, and match user_msg.nonce with a message ID. Set untilFinished to wait for the active turn to stop, or frameSeq and byteOffset to retrieve a large event in chunks.', {
    conversationId: str, afterSeq: int, limit: int, waitMs: int, untilFinished: bool, frameSeq: int, byteOffset: int,
  }, ['conversationId']),
  tool('watch_turn', 'Register a one-time completion notice for a Sol conversation. Set messageId to watch a specific sent or queued message. Notices remain available through notifications across this agent’s turns. Set wake:true to receive a new turn automatically.', {
    conversationId: str, messageId: str, wake: bool,
  }, ['conversationId']),
  tool('notifications', 'Read this agent’s completion and lifecycle approval notices. Pass the last notice ID as after and waitMs up to 25000 for a new notice.', {
    after: int, waitMs: int,
  }),
  tool('browsers', 'List open Sol browser tabs available for UI actions, including the main app and statistics.'),
  tool('browser', 'Operate an open Sol tab for browser-only UI. Inspect returns visible text and controls with CSS selectors. Actions: inspect, click, focus, hover, fill, attach a base64 file to a file input, key, scroll, navigate (Sol home or statistics), back. These actions affect the selected tab.', {
    browserId: str, action: action(['inspect', 'click', 'focus', 'hover', 'fill', 'attach', 'key', 'scroll', 'navigate', 'back']),
    selector: str, value: str, key: str, x: int, y: int, fileName: str, mimeType: str,
  }, ['browserId', 'action']),
  tool('request_server_action', 'Ask a human in Sol to explicitly approve shutting down or restarting the server. Sol executes the action after approval.', {
    action: action(['shutdown', 'restart']), reason: str,
  }, ['action', 'reason']),
];

function bounded(value, fallback, max) {
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, max) : fallback;
}

function jsonChunk(value, byteOffset) {
  const raw = Buffer.from(JSON.stringify(value));
  const offset = bounded(byteOffset, 0, raw.length);
  const end = Math.min(offset + MAX_CHUNK, raw.length);
  return { data: raw.subarray(offset, end).toString('base64'), encoding: 'base64', offset,
    nextOffset: end < raw.length ? end : null, bytes: raw.length };
}

function toolResult(value, error = false) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], ...(error ? { isError: true } : {}) };
}

const fail = (message) => { throw new Error(message); };
const waitTimeout = (value) => bounded(value, 0, WAIT_MS);

function routeList(app) {
  return (app._router?.stack || []).flatMap(({ route }) => {
    if (!route || typeof route.path !== 'string' || !route.path.startsWith('/api/') || PRIVATE_PATH.test(route.path)) return [];
    return Object.keys(route.methods).filter((method) => ['get', 'post', 'put', 'patch', 'delete'].includes(method))
      .map((method) => ({ method: method.toUpperCase(), path: route.path,
        ...API_FIELDS[method.toUpperCase() + ' ' + route.path] }));
  });
}

function apiPath(app, method, pathname) {
  if (typeof pathname !== 'string' || !/^\/api\/(?:[\w.-]+\/)*[\w.-]+$/.test(pathname)) return false;
  const parts = pathname.split('/');
  if (parts.some((part) => part === '..' || part === '.')) return false;
  return routeList(app).some((route) => {
    const pattern = route.path.split('/');
    return method === route.method && parts.length === pattern.length &&
      pattern.every((part, i) => part.startsWith(':') || part === parts[i]);
  });
}

function validateInput(name, args) {
  const schema = tools.find((entry) => entry.name === name)?.inputSchema;
  if (!schema) fail('Unknown Sol tool');
  if (!args || typeof args !== 'object' || Array.isArray(args)) fail('Tool arguments must be an object');
  for (const key of schema.required) if (!Object.hasOwn(args, key)) fail('Missing argument: ' + key);
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) fail('Unknown argument: ' + key);
    const property = schema.properties[key];
    const valid = property.type === 'integer' ? Number.isSafeInteger(value)
      : property.type === 'array' ? Array.isArray(value) && value.every((item) => typeof item === property.items.type)
        : property.type === 'object' ? !!value && typeof value === 'object' && !Array.isArray(value)
          : typeof value === property.type;
    if (!valid || (property.enum && !property.enum.includes(value))) fail('Invalid argument: ' + key);
  }
}

function createSolMcp(app, hooks) {
  const internalKey = secret();
  const grants = new Map();
  const watchers = new Map();
  const inboxes = new Map();
  const eventWaiters = new Map();
  const noticeWaiters = new Map();
  const browsers = new Map();
  const browserRequests = new Map();
  const approvals = new Map();
  let noticeId = Date.now();
  let stateTimer = null;

  function loadState() {
    try {
      const state = JSON.parse(fs.readFileSync(hooks.stateFile, 'utf8'));
      for (const [id, items] of state.inboxes || []) {
        inboxes.set(id, items);
        noticeId = Math.max(noticeId, items.at(-1)?.id || 0);
      }
      for (const [id, items] of state.watchers || []) watchers.set(id, items);
    } catch (err) {
      if (err.code !== 'ENOENT') hooks.log('sol-mcp.state.read', { error: err.message });
    }
  }

  function saveState() {
    stateTimer = null;
    const durable = (map, keep) => [...map].filter(([id]) => !hooks.isAnonymous(id))
      .map(([id, items]) => [id, items.filter(keep)]).filter(([, items]) => items.length);
    try {
      atomicWriteSync(hooks.stateFile, JSON.stringify({
        watchers: durable(watchers, (watch) => !hooks.isAnonymous(watch.owner)),
        inboxes: durable(inboxes, (notice) => !hooks.isAnonymous(notice.conversationId)),
      }));
    } catch (err) { hooks.log('sol-mcp.state.write', { error: err.message }); }
  }

  function stateChanged() {
    if (!stateTimer) stateTimer = setTimeout(saveState, 100).unref();
  }

  loadState();
  process.on('exit', () => { if (stateTimer) saveState(); });

  const rpc = express();
  rpc.disable('x-powered-by');
  rpc.post('/mcp', (req, res, next) => {
    const auth = req.headers.authorization;
    const grant = typeof auth === 'string' && grants.get(auth.slice(7));
    if (req.headers.origin || !auth?.startsWith('Bearer ') || !grant) return res.sendStatus(403);
    req.solGrant = grant;
    next();
  }, express.json({ limit: '66mb' }), async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    const reply = await rpcMessage(req.body, req.solGrant, controller.signal);
    if (!res.destroyed) {
      if (reply) res.json(reply);
      else res.sendStatus(204);
    }
  });
  rpc.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    res.status(err.status || 500).json({ error: 'invalid-sol-mcp-request' });
  });
  const server = http.createServer((req, res) => {
    if (req.url === '/mcp') return rpc(req, res);
    if (!req.url.startsWith('/api/') || req.headers['x-sol-mcp-internal'] !== internalKey) {
      res.writeHead(403).end();
      return;
    }
    req.solMcpAdmin = req.headers['x-sol-mcp-admin'] === '1';
    app(req, res);
  });
  server.on('error', (err) => hooks.log('sol-mcp.listen', { error: err.message }));
  server.listen(0, '127.0.0.1').unref();

  function definition(session, admin) {
    const address = server.address();
    if (!address) fail('Sol MCP listener is unavailable');
    let grant = session.solMcpGrant;
    if (!grant) {
      grant = secret();
      session.solMcpGrant = grant;
      session.solMcpAdmin = admin;
      grants.set(grant, { owner: session.id, admin });
    }
    return {
      command: process.execPath,
      args: [path.join(__dirname, '..', 'tools', 'sol-mcp.js')],
      env: { SOL_MCP_PORT: String(address.port), SOL_MCP_TOKEN: grant },
    };
  }

  function claudeConfig(session, config) {
    session.solMcpConfigDir ||= fs.mkdtempSync(path.join(os.tmpdir(), 'sol-mcp-'));
    const file = path.join(session.solMcpConfigDir, 'config.json');
    fs.writeFileSync(file, config, { mode: 0o600 });
    return file;
  }

  function revoke(session) {
    grants.delete(session.solMcpGrant);
    session.solMcpGrant = null;
    if (session.solMcpConfigDir) {
      try { fs.rmSync(session.solMcpConfigDir, { recursive: true, force: true }); } catch {}
      session.solMcpConfigDir = null;
    }
  }

  function callApi(args, admin) {
    if (!apiPath(app, args.method, args.path)) fail('Use an available method and path from discover');
    const url = new URL(args.path, 'http://127.0.0.1');
    for (const [key, value] of Object.entries(args.query || {})) {
      for (const val of Array.isArray(value) ? value : [value]) {
        if (val != null && ['string', 'number', 'boolean'].includes(typeof val)) url.searchParams.append(key, String(val));
      }
    }
    const body = args.body === undefined ? null : JSON.stringify(args.body);
    if (body && (args.method === 'GET' || Buffer.byteLength(body) > MAX_REQUEST)) fail('Invalid API body');
    const offset = bounded(args.offset, 0, Number.MAX_SAFE_INTEGER);
    if (offset && args.method !== 'GET') fail('Only GET responses support replay by byte offset');
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port: server.address().port, path: url.pathname + url.search, method: args.method,
        headers: {
          'x-sol-mcp-internal': internalKey,
          'x-sol-mcp-admin': admin ? '1' : '0',
          ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
        },
      }, (res) => {
        let received = 0;
        const chunks = [];
        const type = res.headers['content-type'] || 'application/octet-stream';
        res.on('error', reject);
        res.on('data', (chunk) => {
          const start = Math.max(0, offset - received);
          const end = Math.min(chunk.length, offset + MAX_CHUNK - received);
          if (start < end) chunks.push(chunk.subarray(start, end));
          received += chunk.length;
        });
        res.on('end', () => {
          const data = Buffer.concat(chunks);
          let result = null;
          let encoding = 'base64';
          if (!offset && received <= MAX_CHUNK && /^application\/json\b/i.test(type)) {
            try { result = JSON.parse(data.toString('utf8')); encoding = 'json'; } catch {}
          } else if (!offset && received <= MAX_CHUNK && /^text\//i.test(type)) {
            result = data.toString('utf8');
            encoding = 'utf8';
          }
          resolve({
            status: res.statusCode, type, encoding, data: encoding === 'base64' ? data.toString('base64') : result,
            ...(res.headers.location ? { location: res.headers.location } : {}),
            offset, nextOffset: offset + data.length < received ? offset + data.length : null, bytes: received,
          });
        });
      });
      req.on('error', reject);
      req.setTimeout(60000, () => req.destroy(new Error('Sol API timed out')));
      req.end(body || undefined);
    });
  }

  function waitFor(map, key, ms, signal, ready) {
    if (!ms || signal.aborted || ready()) return Promise.resolve();
    return new Promise((resolve) => {
      const set = map.get(key) || new Set();
      map.set(key, set);
      if (set.size >= 24) { resolve(); return; }
      function finish() {
        clearTimeout(timer);
        set.delete(check);
        if (!set.size) map.delete(key);
        signal.removeEventListener('abort', finish);
        resolve();
      }
      function check() { if (ready()) finish(); }
      const timer = setTimeout(finish, ms);
      set.add(check);
      signal.addEventListener('abort', finish, { once: true });
    });
  }
  function notifyWaiters(map, key) {
    for (const check of map.get(key) || []) check();
  }

  function notify(owner, data) {
    const item = { id: ++noticeId, at: Date.now(), ...data };
    if (!inboxes.has(owner) && inboxes.size >= 512) inboxes.delete(inboxes.keys().next().value);
    const inbox = inboxes.get(owner) || [];
    inbox.push(item);
    if (inbox.length > 100) inbox.shift();
    inboxes.set(owner, inbox);
    stateChanged();
    notifyWaiters(noticeWaiters, owner);
    return item;
  }

  function completeWatch(watch, completion) {
    const item = notify(watch.owner, { ...completion, watchId: watch.id });
    if (watch.wake) hooks.wake(watch.owner, item, watch.admin);
    return item;
  }

  function watchTurn(owner, target, messageId, wake, admin) {
    const watch = { id: crypto.randomUUID(), owner, messageId, wake: !!wake, admin: !!admin,
      started: !!target.solActiveTurn && (!messageId || target.solActiveTurn.messageId === messageId) };
    if (wake && target.id === owner) fail('A turn cannot wake its own conversation');
    if (!watchers.has(target.id) && watchers.size >= 256) fail('Too many watched conversations');
    const watches = watchers.get(target.id) || [];
    if (watches.length >= 50) fail('Too many watches for this conversation');
    const completed = target.solCompletions || [];
    const previous = messageId ? completed.find((item) => item.messageId === messageId) :
      (!target.running && !target.solActiveTurn && completed.at(-1)) || null;
    if (previous) return { watchId: watch.id, completed: completeWatch(watch, previous) };
    watches.push(watch);
    watchers.set(target.id, watches);
    stateChanged();
    return { watchId: watch.id, completed: null };
  }

  function complete(session, messageId, status, seq = session.seq) {
    const completion = { kind: 'turn_finished', conversationId: session.id, messageId, status, seq };
    const list = session.solCompletions ||= [];
    list.push(completion);
    if (list.length > 100) list.shift();
    const watches = watchers.get(session.id);
    if (!watches) return;
    const remaining = watches.filter((watch) => watch.messageId && watch.messageId !== messageId);
    if (remaining.length) watchers.set(session.id, remaining);
    else watchers.delete(session.id);
    for (const watch of watches) {
      if (!watch.messageId || watch.messageId === messageId) completeWatch(watch, completion);
    }
  }

  function frame(session, frame) {
    const duetStart = frame.kind === 'duet' && frame.ev === 'turn_start';
    if (frame.kind === 'user_msg' || duetStart) {
      const messageId = duetStart ? `duet-${frame.turn}-${frame.role}-${frame.version}` : frame.nonce || null;
      session.solActiveTurn = { messageId, status: 'finished' };
      for (const watch of watchers.get(session.id) || []) {
        if (!watch.messageId || watch.messageId === messageId) {
          watch.started = true;
          stateChanged();
        }
      }
    }
    if (frame.kind === 'halt' && session.solActiveTurn) session.solActiveTurn.status = frame.reason || 'interrupted';
    const duetEnd = frame.kind === 'duet' && ['turn_end', 'supervisor', 'error', 'finished'].includes(frame.ev);
    if (((frame.kind === 'busy' && !frame.running) || duetEnd) && session.solActiveTurn) {
      const turn = session.solActiveTurn;
      session.solActiveTurn = null;
      complete(session, turn.messageId, duetEnd && frame.ev === 'error' ? 'error' : turn.status, frame.seq);
    }
    notifyWaiters(eventWaiters, session.id);
  }

  function reconcileRestart(recovering) {
    for (const [id, watches] of watchers) {
      if (recovering?.has(id)) continue;
      const remaining = watches.filter((watch) => !watch.started);
      if (remaining.length) watchers.set(id, remaining);
      else watchers.delete(id);
      for (const watch of watches) {
        if (watch.started) completeWatch(watch, {
          kind: 'turn_finished', conversationId: id, messageId: watch.messageId || null, status: 'server_restarted', seq: 0,
        });
      }
    }
  }

  function discard(session) {
    revoke(session);
    const pending = watchers.get(session.id) || [];
    watchers.delete(session.id);
    for (const watch of pending) completeWatch(watch, {
      kind: 'turn_finished', conversationId: session.id, messageId: watch.messageId, status: 'deleted', seq: session.seq,
    });
    inboxes.delete(session.id);
    stateChanged();
    for (const [target, watches] of watchers) {
      const remaining = watches.filter((watch) => watch.owner !== session.id);
      if (remaining.length) watchers.set(target, remaining);
      else watchers.delete(target);
    }
  }

  function sendApproval(ws, requestId, approval) {
    if (!approval.tokens.has(ws)) approval.tokens.set(ws, secret());
    const { action, reason, owner, expiresAt, source } = approval;
    hooks.send(ws, { kind: 'sol_mcp_approval', requestId, action, reason, owner, expiresAt, source,
      approvalToken: approval.tokens.get(ws) });
  }

  function registerBrowser(ws, msg) {
    if (!['/', '/index.html', '/stats.html'].includes(msg.page)) return;
    const id = ws.solBrowserId ||= crypto.randomUUID();
    browsers.set(id, { id, ws, page: msg.page, device: ws._device });
    if (msg.page !== '/stats.html') {
      for (const [key, approval] of approvals) {
        if (approval.expiresAt > Date.now()) sendApproval(ws, key, approval);
      }
    }
  }

  function removeBrowser(ws) {
    browsers.delete(ws.solBrowserId);
    for (const [id, item] of browserRequests) {
      if (item.ws === ws) {
        browserRequests.delete(id);
        item.finish({ error: 'Browser disconnected' });
      }
    }
  }

  function browserResponse(ws, msg) {
    const pending = browserRequests.get(msg.requestId);
    if (pending?.ws !== ws) return;
    browserRequests.delete(msg.requestId);
    pending.finish(msg.result);
  }

  function browserFor(id, admin) {
    const browser = browsers.get(id);
    if (!browser || (!admin && browser.ws._solAdmin)) fail('Browser is unavailable');
    return browser.ws;
  }

  function browserAction(args, signal, admin) {
    const ws = browserFor(args.browserId, admin);
    if (signal.aborted || browserRequests.size >= 32) fail('Browser busy');
    const requestId = crypto.randomUUID();
    return new Promise((resolve) => {
      const finish = (value) => {
        browserRequests.delete(requestId);
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        resolve(value);
      };
      const cancel = () => finish({ error: 'Browser action cancelled' });
      const timer = setTimeout(() => finish({ error: 'Browser did not respond' }), 8000);
      signal.addEventListener('abort', cancel, { once: true });
      browserRequests.set(requestId, { ws, finish });
      hooks.send(ws, { kind: 'sol_mcp_browser', requestId, args });
    });
  }

  function requestApproval(owner, args, source = 'agent') {
    if (!['shutdown', 'restart'].includes(args.action) || (source === 'agent' && !args.reason.trim())) fail('Action and reason are required');
    const now = Date.now();
    for (const [id, item] of approvals) if (item.expiresAt <= now) approvals.delete(id);
    if (approvals.size >= 8) fail('Too many pending server actions');
    const requestId = crypto.randomUUID();
    const approval = { action: args.action, reason: args.reason.trim().slice(0, 800), owner,
      expiresAt: now + APPROVAL_MS, source, tokens: new Map() };
    approvals.set(requestId, approval);
    setTimeout(() => {
      if (approvals.get(requestId) !== approval) return;
      approvals.delete(requestId);
      if (owner) notify(owner, { kind: 'server_action_resolved', requestId, action: approval.action, status: 'expired' });
    }, APPROVAL_MS).unref();
    for (const browser of browsers.values()) {
      if (browser.page !== '/stats.html') sendApproval(browser.ws, requestId, approval);
    }
    return { requestId, expiresAt: approval.expiresAt, status: 'pending' };
  }

  function resolveApproval(id, approvalToken, approved) {
    const item = approvals.get(id);
    if (!item || item.expiresAt <= Date.now() || typeof approvalToken !== 'string' ||
        ![...item.tokens.values()].includes(approvalToken)) return null;
    approvals.delete(id);
    if (item.owner) notify(item.owner, { kind: 'server_action_resolved', requestId: id, action: item.action, approved });
    return item;
  }

  async function callTool(name, args, grant, signal) {
    const { owner, admin } = grant;
    switch (name) {
      case 'discover':
        return { routes: routeList(app), conversationActions: hooks.actions(), originConversationId: owner };
      case 'api': return callApi(args, admin);
      case 'chats': {
        const rows = hooks.chats(args.query);
        const offset = bounded(args.offset, 0, rows.length);
        const limit = bounded(args.limit, 50, 200) || 1;
        return { chats: rows.slice(offset, offset + limit), total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null };
      }
      case 'create_chat': return hooks.create(args);
      case 'read_chat': return hooks.read(args, bounded(args.offset, 0, Number.MAX_SAFE_INTEGER), bounded(args.limit, 20, 100) || 1);
      case 'send_message': return hooks.sendMessage(grant, args, (owner, target, messageId, wake) => watchTurn(owner, target, messageId, wake, admin));
      case 'conversation_action': {
        const ws = args.action === 'claim_primary' ? browserFor(args.data?.browserId, admin) : null;
        return hooks.dispatch(args.conversationId, args.action, args.data, admin, ws);
      }
      case 'events': {
        const id = args.conversationId;
        const session = hooks.live(id);
        const after = bounded(args.afterSeq, 0, Number.MAX_SAFE_INTEGER);
        const running = () => !!(session?.running || session?.solActiveTurn);
        const ready = () => !session || (args.untilFinished ? !running() : session.seq > after);
        await waitFor(eventWaiters, id, waitTimeout(args.waitMs), signal, ready);
        const log = session?.log || [];
        if (args.frameSeq !== undefined) {
          const frame = log.find((entry) => entry.seq === args.frameSeq);
          if (!frame) fail('Event is no longer in the live log');
          return jsonChunk(frame, args.byteOffset);
        }
        const oldestSeq = log[0]?.seq ?? null;
        const frames = [];
        let bytes = 0;
        let nextSeq = after;
        for (const entry of log) {
          if (entry.seq <= after) continue;
          const size = Buffer.byteLength(JSON.stringify(entry));
          if (frames.length && (frames.length >= (bounded(args.limit, 100, 300) || 1) || bytes + size > MAX_CHUNK)) break;
          frames.push(size > MAX_CHUNK ? { seq: entry.seq, kind: entry.kind, omittedBytes: size } : entry);
          bytes += Math.min(MAX_CHUNK, size);
          nextSeq = entry.seq;
        }
        return { frames, nextSeq, oldestSeq, latestSeq: session?.seq || 0, running: running(),
          gap: !!(after && oldestSeq && after < oldestSeq - 1), completions: (session?.solCompletions || []).slice(-10) };
      }
      case 'watch_turn': {
        const target = hooks.watchTarget(args.conversationId);
        return watchTurn(owner, target, args.messageId, args.wake, admin);
      }
      case 'notifications': {
        const after = bounded(args.after, 0, Number.MAX_SAFE_INTEGER);
        const read = () => (inboxes.get(owner) || []).filter((item) => item.id > after);
        await waitFor(noticeWaiters, owner, waitTimeout(args.waitMs), signal, () => read().length);
        const notices = read();
        return { notices, next: notices.at(-1)?.id || after };
      }
      case 'browsers': return [...browsers.values()].filter((browser) => admin || !browser.ws._solAdmin).map(({ id, page, device }) => ({ id, page, device }));
      case 'browser': return browserAction(args, signal, admin);
      case 'request_server_action': return requestApproval(owner, args);
      default: fail('Unknown Sol tool');
    }
  }

  async function rpcMessage(msg, grant, signal) {
    if (!msg || Array.isArray(msg) || msg.jsonrpc !== '2.0') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };
    if (!Object.hasOwn(msg, 'id')) return null;
    const reply = { jsonrpc: '2.0', id: msg.id };
    const { method, params = {} } = msg;
    if (method === 'initialize') {
      const versions = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
      const protocolVersion = versions.includes(params?.protocolVersion) ? params.protocolVersion : versions.at(-1);
      return { ...reply, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: NAME, version: '1.0.0' } } };
    }
    if (method === 'ping') return { ...reply, result: {} };
    if (method === 'tools/list') return { ...reply, result: { tools } };
    if (method !== 'tools/call') return { ...reply, error: { code: -32601, message: 'Method not found' } };
    try {
      const name = params?.name;
      const args = params?.arguments || {};
      validateInput(name, args);
      if (!hooks.isAnonymous(grant.owner)) hooks.log('sol-mcp.call', { owner: grant.owner, name });
      const data = await callTool(name, args, grant, signal);
      return { ...reply, result: toolResult(data, !!data?.error || data?.status >= 400) };
    } catch (err) {
      return { ...reply, result: toolResult({ error: err.message }, true) };
    }
  }

  return {
    definition, claudeConfig, revoke, discard, frame, complete, reconcileRestart, registerBrowser, removeBrowser, browserResponse, requestApproval, resolveApproval,
    hasWatches: (id) => watchers.has(id),
  };
}

module.exports = { NAME, createSolMcp, jsonChunk };
