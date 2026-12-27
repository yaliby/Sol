#!/usr/bin/env bash
# Enable at login/boot. Start separately when migrating a running unmanaged Sol.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd -P)
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$units/sol.service.d"
install -m 644 "$root/systemd/sol.service" "$units/sol.service"
# WorkingDirectory takes a literal absolute path (spaces are valid).
printf '[Service]\nWorkingDirectory=%s\n' "${root//%/%%}" > "$units/sol.service.d/project.conf"
systemctl --user daemon-reload
systemctl --user enable sol.service
