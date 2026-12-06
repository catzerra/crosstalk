#!/usr/bin/env bash
# Deploy this worktree to the Crosstalk VPS (/opt/crosstalk, systemd unit "crosstalk").
#
#   bash tools/deploy-vps.sh            # deploy and restart
#   bash tools/deploy-vps.sh --dry-run  # list what would be sent
#
# Sends the working tree as it is (uncommitted changes included), without
# data/, .env, node_modules, dist/ or .git. On the server it unpacks into a
# staging folder, runs `npm ci --omit=dev` there, then swaps the app files in and
# restarts the service. /opt/crosstalk/data and /opt/crosstalk/.env are never touched,
# except data/downloads/CrosstalkSetup.exe: the website's "Download for Windows" is the
# Crosstalk Desktop installer (dist/desktop/CrosstalkSetup.exe, cd desktop && npm run dist),
# or else the small Edge-based one (dist/CrosstalkCloudSetup.exe). Uploaded only when it changed.
#
# Env: CROSSTALK_VPS (ssh host, default descent-vps).
set -euo pipefail

HOST="${CROSSTALK_VPS:-descent-vps}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

EXCLUDES=(--exclude=./data --exclude=./.env --exclude=./node_modules --exclude=./desktop/node_modules --exclude=./dist
          --exclude=./.git --exclude='*.log' --exclude=./app/Crosstalk.exe.new)

if [[ "${1:-}" == "--dry-run" ]]; then
  tar -cf - "${EXCLUDES[@]}" . | tar -tvf - | awk '{s+=$3; n++} END {printf "%d entries, %.1f MB\n", n, s/1048576}'
  exit 0
fi

node --check server.js
for f in lib/*.js; do node --check "$f"; done

echo "Uploading $(basename "$ROOT") to $HOST:/opt/crosstalk ..."
# tar exits 1 for "file changed as we read it" (someone saving a file mid-deploy): not fatal.
{ tar -cf - --warning=no-file-changed "${EXCLUDES[@]}" . || [ $? -eq 1 ]; } | ssh -o BatchMode=yes "$HOST" \
  'set -e; rm -rf /opt/crosstalk/.incoming; install -d -o crosstalk -g crosstalk /opt/crosstalk/.incoming;
   tar -xf - -C /opt/crosstalk/.incoming --no-same-owner; chown -R crosstalk:crosstalk /opt/crosstalk/.incoming'

ssh -o BatchMode=yes "$HOST" 'bash -s' <<'REMOTE'
set -euo pipefail
APP=/opt/crosstalk
NEW=$APP/.incoming
echo "Installing dependencies ..."
runuser -u crosstalk -- env HOME="$APP" npm ci --omit=dev --no-audit --no-fund --prefix "$NEW" --cache /tmp/crosstalk-npm >/dev/null
systemctl stop crosstalk || true
# Swap: everything except data/, .env (and its .env.* backups) and the staging folder is replaced.
find "$APP" -mindepth 1 -maxdepth 1 ! -name data ! -name .env ! -name '.env.*' ! -name .incoming -exec rm -rf {} +
find "$NEW" -mindepth 1 -maxdepth 1 -exec mv -t "$APP" {} +
rmdir "$NEW"
chmod 700 "$APP/data"
systemctl enable --now crosstalk >/dev/null 2>&1 || systemctl start crosstalk
sleep 3
if systemctl is-active --quiet crosstalk; then
  echo "crosstalk is running: $(node -p "require('$APP/package.json').version")"
else
  echo "crosstalk FAILED to start:"; journalctl -u crosstalk -n 30 --no-pager; exit 1
fi
REMOTE

# The website's "Download for Windows" (/download/windows): Crosstalk Desktop (Electron), else the small Edge-based app.
SETUP="dist/desktop/CrosstalkSetup.exe"
[[ -f "$SETUP" ]] || SETUP="dist/CrosstalkCloudSetup.exe"
if [[ -f "$SETUP" ]]; then
  LOCAL_SUM=$(sha256sum "$SETUP" | cut -d' ' -f1)
  REMOTE_SUM=$(ssh -o BatchMode=yes "$HOST" 'sha256sum /opt/crosstalk/data/downloads/CrosstalkSetup.exe 2>/dev/null | cut -d" " -f1' || true)
fi
if [[ -f "$SETUP" && "$LOCAL_SUM" == "$REMOTE_SUM" ]]; then
  echo "Download for Windows is already $SETUP."
elif [[ -f "$SETUP" ]]; then
  echo "Uploading $SETUP for Download for Windows ($(du -h "$SETUP" | cut -f1)) ..."
  ssh -o BatchMode=yes "$HOST" 'set -e; D=/opt/crosstalk/data/downloads; install -d -m 700 -o crosstalk -g crosstalk "$D";
    cat > "$D/.setup.part"; chown crosstalk:crosstalk "$D/.setup.part"; mv "$D/.setup.part" "$D/CrosstalkSetup.exe"' < "$SETUP"
else
  echo "No Windows installer in dist/, so the download stays as it was (build: cd desktop && npm run dist)."
fi
echo "Done. https://crosstalk.kiet.tech"
