#!/usr/bin/env bash
# Destructive only within its own unique CI test user, unit and temporary tree.
# Run as root on an ephemeral systemd runner, with a freshly built Linux SEA.
set -euo pipefail
set +x
[ "$(id -u)" -eq 0 ] || { echo 'This integration test needs root.' >&2; exit 1; }
systemctl show --property=Version >/dev/null
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
SEA="$ROOT/server/dist/rdp-manager-server"
[ -x "$SEA" ] || { echo 'Build the Linux SEA first.' >&2; exit 1; }
work="$(mktemp -d /tmp/rdp-s07-ci.XXXXXXXX)"
suffix="$(printf '%s' "${work##*.}" | tr '[:upper:]' '[:lower:]')"
user="rdps07${suffix}"
unit="rdp-s07-ci-${suffix}.service"
unit_path="/etc/systemd/system/$unit"
created_unit=0
user_may_exist=0
cleanup() {
  result=$?
  set +e
  if [ "$result" -ne 0 ]; then
    echo 'Linux integration test failed; diagnostic output follows.' >&2
    for log in "$work/weak.log" "$work/install.log" "$work/upgrade.log"; do
      if [ -f "$log" ]; then cat "$log" >&2; fi
    done
    if [ "$created_unit" = 1 ]; then journalctl -u "$unit" -n 40 --no-pager >&2; fi
  fi
  if [ "$created_unit" = 1 ]; then
    systemctl disable --now "$unit" >/dev/null 2>&1
    rm -f -- "$unit_path"
    systemctl daemon-reload >/dev/null 2>&1
  fi
  if [ "$user_may_exist" = 1 ] && id "$user" >/dev/null 2>&1; then userdel "$user"; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
if id "$user" >/dev/null 2>&1 || [ -e "$unit_path" ]; then
  echo 'Integration-test resource name already exists; refusing to use it.' >&2
  exit 1
fi
# A fresh host has no unit file. Exercise the exact query used by install.sh
# before reserving our test unit, rather than testing only a loaded unit.
missing_state="$(systemctl show --property=LoadState --value "$unit")" || {
  echo 'systemd could not query a unit that does not exist.' >&2; exit 1;
}
[ "$missing_state" = not-found ] || { echo "Unexpected initial LoadState: $missing_state" >&2; exit 1; }
chmod 755 "$work"
mkdir -p "$work/source"
cp "$SEA" "$work/source/rdp-manager-server"
cp -r "$ROOT/server/web" "$work/source/web"
# Give the temporary instance its own loopback-only port and isolated service.
port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
python3 - "$ROOT" "$work" "$user" "$unit" "$port" <<'PY'
from pathlib import Path
import sys
root, work, user, unit, port = sys.argv[1:]
src = Path(root) / 'server/installer/linux'
dest = Path(work) / 'source'
install = (src / 'install.sh').read_text()
install = install.replace('DEST=/opt/rdp-manager-server', f'DEST={work}/installed')
install = install.replace('SERVICE_USER=rdp-manager', f'SERVICE_USER={user}')
install = install.replace('rdp-manager-server.service', unit)
install = install.replace('systemctl enable --now rdp-manager-server', f'systemctl enable --now {unit}')
(dest / 'install.sh').write_text(install)
service = (src / 'rdp-manager-server.service').read_text()
service = service.replace('/opt/rdp-manager-server', f'{work}/installed')
service = service.replace('User=rdp-manager', f'User={user}').replace('Group=rdp-manager', f'Group={user}')
service = service.replace('[Service]', f'[Service]\nEnvironment=RDP_MANAGER_HOST=127.0.0.1\nEnvironment=RDP_MANAGER_PORT={port}')
(dest / unit).write_text(service)
PY
# Reserve our exact resources before allowing the installer to touch them.
# Reserve a valid but stopped test unit. An empty unit would have LoadState=bad-setting.
# noclobber prevents replacing an existing unit if another process races us.
(set -C; cat "$work/source/$unit" > "$unit_path") || { echo 'Could not reserve test unit.' >&2; exit 1; }
created_unit=1
useradd --system --no-create-home --shell /usr/sbin/nologin "$user"
user_may_exist=1
systemctl daemon-reload
if printf '%s' 'admin123' | bash "$work/source/install.sh" --initial-password-stdin >"$work/weak.log" 2>&1; then
  echo 'Weak password unexpectedly accepted.' >&2; exit 1
fi
if systemctl is-active --quiet "$unit"; then echo 'Service started after rejected setup.' >&2; exit 1; fi
password='CI-unique-administrator-passphrase-527'
printf '%s' "$password" | bash "$work/source/install.sh" --initial-password-stdin >"$work/install.log" 2>&1
systemctl is-active --quiet "$unit"
# Test HTTP health and actual authentication; this fixed credential is test-only.
check_login() {
python3 - "$port" "$password" <<'PY'
import json, sys, time, urllib.request
port, password = sys.argv[1:]
url = f'http://127.0.0.1:{port}'
for _ in range(60):
    try:
        with urllib.request.urlopen(url + '/api/health', timeout=2) as r:
            if r.status == 200: break
    except OSError: time.sleep(.2)
else: raise SystemExit('service health check timed out')
request = urllib.request.Request(url + '/api/login', data=json.dumps({'username':'admin','password':password}).encode(), headers={'Content-Type':'application/json'})
with urllib.request.urlopen(request, timeout=10) as r:
    data = json.load(r)
assert data['user']['role'] == 'admin' and not data['user']['must_change_password'] and data['token']
PY
}
check_login
# Upgrade the active service: the installer must stop it before replacement
# and restart it without changing the original administrator.
printf '%s' 'A different unused passphrase' | bash "$work/source/install.sh" --initial-password-stdin >"$work/upgrade.log" 2>&1
systemctl is-active --quiet "$unit"
check_login
# The password passed to the existing database is ignored.
printf '%s' "$password" | runuser -u "$user" -- env RDP_MANAGER_DATA="$work/installed/data" "$work/installed/rdp-manager-server" --initial-setup-raw >"$work/recheck.log"
grep -Fq 'already_initialized' "$work/recheck.log"
if grep -Fq "$password" "$work/install.log" "$work/upgrade.log" "$work/recheck.log"; then
  echo 'Test password appeared in installer logs.' >&2; exit 1
fi
echo 'Linux systemd/runuser initial setup integration passed.'
