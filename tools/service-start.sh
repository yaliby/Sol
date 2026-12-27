#!/usr/bin/env bash
# systemd places this process in the server leaf of a delegated cgroup v2 tree.
set -euo pipefail
leaf=$(awk -F: '$1 == "0" {print $3}' /proc/self/cgroup)
[[ "$leaf" == */server ]] || { echo 'Expected a delegated server cgroup' >&2; exit 1; }
group="/sys/fs/cgroup${leaf%/server}"
workers="$group/workers"
echo +memory > "$group/cgroup.subtree_control"
mkdir -p "$workers"
read -r ram_kib < <(awk '$1 == "MemTotal:" {print $2}' /proc/meminfo)
budget=$((ram_kib * 1024 * 65 / 100))
echo "${SOL_WORKER_MEMORY_MAX:-$budget}" > "$workers/memory.max"
echo "${SOL_WORKER_SWAP_MAX:-1073741824}" > "$workers/memory.swap.max"
export SOL_WORKER_CGROUP="$workers" SOL_MANAGED_SERVICE=1
exec node server.js
