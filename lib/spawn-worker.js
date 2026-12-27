'use strict';

const { spawn } = require('node:child_process');

// Move before exec so the CLI and even detached grandchildren inherit the limit.
// exec preserves the PID, stdio and signals expected by the provider bridges.
module.exports = function spawnWorker(command, args, options) {
  const group = process.env.SOL_WORKER_CGROUP;
  if (!group) return spawn(command, args, options);
  const enter = 'printf "%s\\n" "$$" > "$1/cgroup.procs" || exit 1\n' +
    'shift\nunset SOL_WORKER_CGROUP SOL_MANAGED_SERVICE\nexec "$@"';
  return spawn('/bin/sh', ['-c', enter, 'sol-worker', group, command, ...args], options);
};
