#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
install -d "$HOME/.local/bin" "$HOME/.config/systemd/user"
install -m 755 target/release/viberouter "$HOME/.local/bin/viberouter.new"
mv -f "$HOME/.local/bin/viberouter.new" "$HOME/.local/bin/viberouter"
install -m 644 packaging/viberouter.service "$HOME/.config/systemd/user/viberouter.service"
systemctl --user daemon-reload
systemctl --user enable viberouter.service
systemctl --user restart viberouter.service
