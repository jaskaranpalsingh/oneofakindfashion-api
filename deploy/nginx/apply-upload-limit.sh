#!/usr/bin/env bash
set -eu

LIMIT_MB=32
LEGACY_TARGET="/etc/nginx/conf.d/ookf-upload-limit.conf"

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
  rm -rf "$BACKUP_DIR"
}
trap 'status=$?; if [ "$status" -ne 0 ]; then restore; else rm -rf "$BACKUP_DIR"; fi' EXIT

$SUDO cp -a /etc/nginx "$BACKUP_DIR/nginx"

# An earlier deploy added this file, which duplicated an existing http-level directive.
$SUDO rm -f "$LEGACY_TARGET"

$SUDO env LIMIT_MB="$LIMIT_MB" node <<'NODE'
const fs = require("fs");
const path = require("path");

const limitMb = Number(process.env.LIMIT_MB);
const limitBytes = limitMb * 1024 * 1024;
const root = "/etc/nginx/nginx.conf";

function toBytes(value) {
  const match = /^(\d+)([kKmMgG]?)$/.exec(value.replace(/^["']|["']$/g, ""));
  if (!match) return null;
  const size = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (unit === "k") return size * 1024;
  if (unit === "m") return size * 1024 * 1024;
  if (unit === "g") return size * 1024 * 1024 * 1024;
  return size;
}

function expandInclude(pattern) {
  const resolved = path.isAbsolute(pattern) ? pattern : path.resolve("/etc/nginx", pattern);
  const dir = path.dirname(resolved);
  const base = path.basename(resolved);
  const regex = new RegExp(
    "^" +
      base
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".") +
      "$"
  );
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => regex.test(name))
    .sort()
    .map((name) => path.join(dir, name))
    .filter((file) => {
      try {
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    });
}

const files = new Map();
const httpDirectives = [];
const nestedDirectives = [];
let httpOpen = null;
const visited = new Set();

function scan(file, context) {
  let real;
  try {
    real = fs.realpathSync(file);
  } catch {
    return;
  }
  const key = real + "\0" + context;
  if (visited.has(key)) return;
  visited.add(key);

  if (!files.has(real)) {
    files.set(real, fs.readFileSync(real, "utf8"));
  }

  const content = files.get(real);
  const stack = [context];
  let i = 0;
  let word = "";
  let wordStart = 0;
  let tokens = [];

  const flush = () => {
    if (word) tokens.push({ text: word, start: wordStart });
    word = "";
  };

  while (i < content.length) {
    const ch = content[i];
    if (ch === "#") {
      flush();
      while (i < content.length && content[i] !== "\n") i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (!word) wordStart = i;
      const quote = ch;
      word += ch;
      i++;
      while (i < content.length && content[i] !== quote) {
        if (content[i] === "\\" && i + 1 < content.length) {
          word += content[i] + content[i + 1];
          i += 2;
          continue;
        }
        word += content[i++];
      }
      if (i < content.length) word += content[i++];
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      i++;
      continue;
    }
    if (ch === "{" || ch === ";" || ch === "}") {
      flush();
      const current = stack[stack.length - 1];
      if (ch === "{") {
        const name = tokens[0] ? tokens[0].text : "";
        if (name === "http" && current === "main" && !httpOpen) {
          httpOpen = { file: real, index: i };
        }
        stack.push(name || "block");
      } else if (ch === "}") {
        if (stack.length > 1) stack.pop();
      } else if (tokens[0] && tokens[0].text === "include" && tokens[1]) {
        const pattern = tokens[1].text.replace(/^["']|["']$/g, "");
        for (const included of expandInclude(pattern)) {
          scan(included, current);
        }
      } else if (tokens[0] && tokens[0].text === "client_max_body_size" && tokens[1]) {
        const directive = {
          file: real,
          valueStart: tokens[1].start,
          valueEnd: tokens[1].start + tokens[1].text.length,
          value: tokens[1].text,
        };
        if (current === "http") httpDirectives.push(directive);
        else nestedDirectives.push(directive);
      }
      tokens = [];
      i++;
      continue;
    }
    if (!word) wordStart = i;
    word += ch;
    i++;
  }
}

scan(root, "main");

const edits = new Map();
function edit(file, start, end, replacement) {
  if (!edits.has(file)) edits.set(file, []);
  edits.get(file).push({ start, end, replacement });
}

for (const directive of [...httpDirectives, ...nestedDirectives]) {
  const bytes = toBytes(directive.value);
  if (bytes === null || bytes === 0 || bytes >= limitBytes) continue;
  console.log(
    `Raising ${directive.file}: client_max_body_size ${directive.value} -> ${limitMb}m`
  );
  edit(directive.file, directive.valueStart, directive.valueEnd, `${limitMb}m`);
}

if (!httpDirectives.length) {
  if (!httpOpen) {
    console.error("Could not find the nginx http block.");
    process.exit(1);
  }
  console.log(`Adding client_max_body_size ${limitMb}m to ${httpOpen.file}`);
  edit(httpOpen.file, httpOpen.index + 1, httpOpen.index + 1, `\n    client_max_body_size ${limitMb}m;`);
}

for (const [file, changes] of edits) {
  let content = files.get(file);
  changes
    .sort((a, b) => b.start - a.start)
    .forEach((change) => {
      content = content.slice(0, change.start) + change.replacement + content.slice(change.end);
    });
  fs.writeFileSync(file, content);
}

console.log(
  httpDirectives.length
    ? "Kept the existing http-level client_max_body_size directive."
    : "Added an http-level client_max_body_size directive."
);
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
