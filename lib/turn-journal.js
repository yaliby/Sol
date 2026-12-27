'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { syncDirectory } = require('./atomic-write');
const { StringDecoder } = require('node:string_decoder');

const durableKinds = new Set(['user_msg', 'busy', 'halt', 'event', 'permission', 'permission_resolved',
  'permission_cancel', 'dialog', 'dialog_resolved', 'god_allow', 'router']);
const fileName = /^[a-zA-Z0-9_-]{1,64}\.jsonl$/;

module.exports = function createTurnJournal(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const open = new Map();
  const file = (id) => path.join(dir, id + '.jsonl');
  // flock on an inherited open file description stays held by this process.
  // Linux releases it even on SIGKILL or power loss.
  function lock() {
    if (process.platform !== 'linux') return;
    const fd = fs.openSync(path.join(dir, '.lock'), 'a', 0o600);
    const result = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
    if (result.status === 0) return;
    fs.closeSync(fd);
    throw result.error || Error('Another Sol process owns this recovery store');
  }
  function close(id) {
    if (!open.has(id)) return;
    fs.closeSync(open.get(id));
    open.delete(id);
  }
  function append(id, record, sync = true) {
    if (!fileName.test(id + '.jsonl') || id.startsWith('anon-')) throw Error('Invalid journal id');
    if (!open.has(id)) {
      const existed = fs.existsSync(file(id));
      open.set(id, fs.openSync(file(id), 'a', 0o600));
      if (!existed) syncDirectory(dir);
    }
    const fd = open.get(id);
    fs.writeFileSync(fd, JSON.stringify(record) + '\n');
    if (sync) fs.fdatasyncSync(fd);
  }
  function frame(id, value) {
    if (!durableKinds.has(value.kind)) return;
    // Deltas are already handed to the OS before broadcast. The next block
    // boundary commits them together with the completed text or tool input.
    const delta = value.evt?.event?.type === 'content_block_delta';
    append(id, { frame: value }, !delta);
    if (value.kind === 'busy' && !value.running) close(id);
  }
  function clear(id) {
    close(id);
    try { fs.unlinkSync(file(id)); syncDirectory(dir); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  function quarantine(id) {
    close(id);
    fs.renameSync(file(id), file(id) + '.damaged-' + Date.now());
    syncDirectory(dir);
  }
  function read(id, visit) {
    const fd = fs.openSync(file(id), 'r+');
    const buffer = Buffer.alloc(64 * 1024);
    const decoder = new StringDecoder('utf8');
    let tail = '', committed = 0;
    try {
      let n;
      while ((n = fs.readSync(fd, buffer)) > 0) {
        const rows = (tail + decoder.write(buffer.subarray(0, n))).split('\n');
        tail = rows.pop();
        for (const row of rows) {
          visit(JSON.parse(row));
          committed += Buffer.byteLength(row) + 1;
        }
      }
      if (fs.fstatSync(fd).size !== committed) {
        fs.ftruncateSync(fd, committed);
        fs.fsyncSync(fd);
      }
    } finally { fs.closeSync(fd); }
  }
  return { lock, append, frame, clear, close, read, quarantine,
    ids: () => fs.readdirSync(dir).filter((name) => fileName.test(name) && !name.startsWith('anon-')).map((name) => name.slice(0, -6)) };
};
