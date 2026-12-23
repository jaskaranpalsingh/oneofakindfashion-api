#!/usr/bin/env bash
set -eu

LIMIT_MB=32
SOURCE="$(cd "$(dirname "$0")" && pwd)/upload-limit.conf"
TARGET="/etc/nginx/conf.d/ookf-upload-limit.conf"

if [ "$(id -u)" -eq 0 ]; then
  SUDO=""
elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
  SUDO="sudo -n"
else
  echo "Cannot update the nginx upload limit: the deploy user needs root or passwordless sudo."
  exit 1
fi

if ! command -v nginx >/dev/null 2>&1; then
  echo "nginx was not found on this server."
  exit 1
fi

BACKUP_DIR="$(mktemp -d)"
restore() {
  if [ -d "$BACKUP_DIR/nginx" ]; then
    $SUDO cp -a "$BACKUP_DIR/nginx/." /etc/nginx/
  fi
  if [ ! -f "$BACKUP_DIR/had-target" ]; then
    $SUDO rm -f "$TARGET"
  fi
  rm -rf "$BACKUP_DIR"
}
trap 'status=$?; if [ "$status" -ne 0 ]; then restore; else rm -rf "$BACKUP_DIR"; fi' EXIT

$SUDO cp -a /etc/nginx "$BACKUP_DIR/nginx"
if [ -f "$TARGET" ]; then
  touch "$BACKUP_DIR/had-target"
fi

if [ ! -d /etc/nginx/conf.d ]; then
  $SUDO mkdir -p /etc/nginx/conf.d
fi

if ! $SUDO grep -Eq '^[[:space:]]*include[[:space:]]+/etc/nginx/conf\.d/\*\.conf;' /etc/nginx/nginx.conf; then
  $SUDO sed -i '0,/^[[:space:]]*http[[:space:]]*{/s//&\n    include \/etc\/nginx\/conf.d\/*.conf;/' /etc/nginx/nginx.conf
fi

$SUDO cp "$SOURCE" "$TARGET"
$SUDO chmod 644 "$TARGET"

# A client_max_body_size inside a server or location block overrides the http-level value.
# Raise any smaller existing limits so the API site cannot keep rejecting uploads.
$SUDO env LIMIT_MB="$LIMIT_MB" node <<'NODE'
const fs = require("fs");
const path = require("path");

const limitMb = Number(process.env.LIMIT_MB);
const limitBytes = limitMb * 1024 * 1024;

function toBytes(value) {
  const match = /^(\d+)([kKmMgG]?)$/.exec(value);
  if (!match) return null;
  const size = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (unit === "k") return size * 1024;
  if (unit === "m") return size * 1024 * 1024;
  if (unit === "g") return size * 1024 * 1024 * 1024;
  return size;
}

function walk(dir, seen) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    let real;
    try {
      real = fs.realpathSync(full);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    const stat = fs.statSync(real);
    if (stat.isDirectory()) {
      walk(real, seen);
      continue;
    }
    if (!stat.isFile()) continue;
    let content;
    try {
      content = fs.readFileSync(real, "utf8");
    } catch {
      continue;
    }
    if (!content.includes("client_max_body_size")) continue;
    const next = content.replace(
      /^([ \t]*client_max_body_size[ \t]+)(\d+[kKmMgG]?)([ \t]*;)/gm,
      (line, prefix, value, suffix) => {
        const bytes = toBytes(value);
        if (bytes === null || bytes === 0 || bytes >= limitBytes) return line;
        console.log(`Raising ${full}: client_max_body_size ${value} -> ${limitMb}m`);
        return `${prefix}${limitMb}m${suffix}`;
      }
    );
    if (next !== content) fs.writeFileSync(real, next);
  }
}

walk("/etc/nginx", new Set());
NODE

if ! $SUDO nginx -t; then
  echo "nginx configuration test failed; restoring the previous configuration."
  exit 1
fi

if command -v systemctl >/dev/null 2>&1; then
  $SUDO systemctl reload nginx
else
  $SUDO nginx -s reload
fi

echo "nginx client_max_body_size is at least ${LIMIT_MB}m"
