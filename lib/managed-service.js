'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');

function installed() {
  if (process.platform !== 'linux' || Number(process.env.PORT || 4173) !== 4173) return false;
  const result = spawnSync('systemctl', ['--user', 'show', 'sol.service', '-p', 'WorkingDirectory', '--value'],
    { encoding: 'utf8', timeout: 3000 });
  return result.status === 0 && result.stdout.trim() === path.resolve(__dirname, '..');
}

function start() {
  const result = spawnSync('systemctl', ['--user', 'start', '--no-block', 'sol.service'], { stdio: 'inherit' });
  if (result.status !== 0) throw result.error || Error('systemctl could not start sol.service');
}

module.exports = { installed, start };
