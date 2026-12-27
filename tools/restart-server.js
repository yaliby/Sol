'use strict';
// Detached from Sol so it survives the old server's shutdown.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const service = require('../lib/managed-service');
const pid = Number(process.argv[2]);
if (!Number.isSafeInteger(pid) || pid <= 0) process.exit(1);
const deadline = Date.now() + 15000;
function wait() {
  try { process.kill(pid, 0); }
  catch (err) {
    if (err.code !== 'ESRCH') process.exit(1);
    if (service.installed()) { service.start(); return; }
    const log = fs.openSync('/tmp/sol.log', 'a', 0o600);
    const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      cwd: path.join(__dirname, '..'), env: process.env, detached: true, stdio: ['ignore', log, log],
    });
    server.unref();
    fs.closeSync(log);
    return;
  }
  if (Date.now() < deadline) setTimeout(wait, 100);
}
wait();
