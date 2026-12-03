#!/bin/sh
# Installs the Cotta daemon for the current user (stage 4, E3/E9): no root, no system Node.
#
#   curl -fsSL https://raw.githubusercontent.com/imleon/cotta/main/apps/daemon/install.sh | sh
#   sh install.sh [--version <v>] [--archive <file.tar.gz>] [--no-service] [--connect <address> [--port <p>] [--pair <code>]]
#
# Downloads cotta-<version>-<platform>.tar.gz from GitHub Releases, verifies its sha256, unpacks it to
# ~/.cotta/versions/<version>, points ~/.cotta/current at it, links ~/.local/bin/cotta, detects the PATH from your
# login shell, and runs the server as your login service. Re-running upgrades in place; older versions stay in
# ~/.cotta/versions until removed. Claude Code itself is not installed: install it yourself and sign in.
# With --connect (the command a Cotta app gives for a machine it cannot reach over SSH), it then registers the
# machine and runs `cotta connect`, so the app can reach it directly at that address.
set -eu

REPO="imleon/cotta"
COTTA_HOME="${HOME}/.cotta"
BIN_DIR="${HOME}/.local/bin"
version=""
archive=""
service=1
connect=""
port=""
pair=""

say() { printf '%s\n' "$*"; }
fail() { printf 'cotta install: %s\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --version) [ $# -ge 2 ] || fail "--version needs a value"; version="${2#v}"; shift 2 ;;
    --archive) [ $# -ge 2 ] || fail "--archive needs a file"; archive="$2"; shift 2 ;;
    --no-service) service=0; shift ;;
    --connect) [ $# -ge 2 ] || fail "--connect needs an address"; connect="$2"; shift 2 ;;
    --pair) [ $# -ge 2 ] || fail "--pair needs a code"; pair="$2"; shift 2 ;;
    --port) [ $# -ge 2 ] || fail "--port needs a number"; port="$2"; shift 2 ;;
    -h|--help) sed -n '2,15p' "$0" 2>/dev/null || true; exit 0 ;;
    *) fail "unknown option $1" ;;
  esac
done

[ -z "$connect" ] || [ "$service" -eq 1 ] || fail "--connect needs the service (drop --no-service)"
[ -z "$pair" ] || [ -n "$connect" ] || fail "--pair goes with --connect"
[ -z "$port" ] || [ -n "$connect" ] || fail "--port goes with --connect"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64|Linux-amd64) platform="linux-x64" ;;
  Linux-aarch64|Linux-arm64) platform="linux-arm64" ;;
  Darwin-arm64) platform="darwin-arm64" ;;
  Darwin-x86_64) fail "Intel Macs are not supported yet; Cotta runs on Apple Silicon Macs and on Linux (x64, arm64)." ;;
  *) fail "unsupported platform $(uname -s) $(uname -m); Cotta runs on Linux (x64, arm64) and Apple Silicon Macs." ;;
esac

# curl, then wget when curl is missing or fails (a curl built without the machine's CA bundle or proxy setup while
# wget works is common enough). Each prints why it failed.
has_curl=; has_wget=
command -v curl >/dev/null 2>&1 && has_curl=1
command -v wget >/dev/null 2>&1 && has_wget=1
[ -n "$has_curl$has_wget" ] || fail "curl or wget is required"
fetch() {
  if [ -n "$has_curl" ] && curl -fsSL --retry 3 -o "$2" "$1"; then return 0; fi
  if [ -n "$has_wget" ]; then
    [ -n "$has_curl" ] && say "curl could not download it; trying wget."
    wget -q -O "$2" "$1" && return 0
    echo "wget: download failed (exit $?)" >&2
  fi
  return 1
}
fetch_stdout() {
  if [ -n "$has_curl" ] && curl -fsSL --retry 3 "$1"; then return 0; fi
  [ -n "$has_wget" ] && wget -q -O - "$1"
}
command -v tar >/dev/null 2>&1 || fail "tar is required"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else fail "sha256sum or shasum is required to verify the download"
  fi
}

tmp=$(mktemp -d "${TMPDIR:-/tmp}/cotta-install.XXXXXX")
trap 'rm -rf "$tmp"' EXIT INT TERM

if [ -n "$archive" ]; then
  [ -f "$archive" ] || fail "no such archive: $archive"
  name=$(basename "$archive" .tar.gz)
  version="${name#cotta-}"
  version="${version%-"$platform"}"
  [ "$name" = "cotta-${version}-${platform}" ] || fail "$archive is not a $platform build (expected cotta-<version>-${platform}.tar.gz)"
  cp "$archive" "$tmp/$name.tar.gz"
  if [ -f "$archive.sha256" ]; then cp "$archive.sha256" "$tmp/$name.tar.gz.sha256"; fi
else
  if [ -z "$version" ]; then
    # The newest release, prereleases included (Cotta has no stable release yet).
    version=$(fetch_stdout "https://api.github.com/repos/${REPO}/releases?per_page=1" | sed -n 's/.*"tag_name": *"v\{0,1\}\([^"]*\)".*/\1/p' | head -n 1)
    [ -n "$version" ] || fail "could not find the latest release; pass --version"
  fi
  name="cotta-${version}-${platform}"
  base="https://github.com/${REPO}/releases/download/v${version}"
  say "Downloading ${name}…"
  fetch "${base}/${name}.tar.gz" "$tmp/$name.tar.gz" || fail "download failed: ${base}/${name}.tar.gz"
  fetch "${base}/${name}.tar.gz.sha256" "$tmp/$name.tar.gz.sha256" || fail "checksum download failed"
fi

if [ -f "$tmp/$name.tar.gz.sha256" ]; then
  expected=$(cut -d' ' -f1 "$tmp/$name.tar.gz.sha256")
  actual=$(sha256_of "$tmp/$name.tar.gz")
  [ "$expected" = "$actual" ] || fail "checksum mismatch for $name.tar.gz"
elif [ -z "$archive" ]; then
  fail "no checksum for $name.tar.gz"
else
  say "No $archive.sha256 beside the archive; installing it unverified."
fi

mkdir -p "$COTTA_HOME/versions" "$BIN_DIR"
chmod 700 "$COTTA_HOME"
tar -xzf "$tmp/$name.tar.gz" -C "$tmp"
[ -x "$tmp/$name/bin/cotta" ] || fail "$name.tar.gz has no bin/cotta"
rm -rf "$COTTA_HOME/versions/$version"
mv "$tmp/$name" "$COTTA_HOME/versions/$version"
# Switch versions with one rename, so `current` always points at a complete install.
# Replace the link itself: a plain `mv` onto the old link follows it and drops the new link inside the old version's
# directory (GNU takes -T, BSD/macOS -h for this; otherwise remove, then move). Earlier installers left such links
# behind; they go too.
previous=$(readlink "$COTTA_HOME/current" 2>/dev/null | sed -n 's#^versions/##p')
rm -f "$COTTA_HOME/current.new" "$COTTA_HOME"/versions/*/current.new
ln -s "versions/$version" "$COTTA_HOME/current.new"
mv -fT "$COTTA_HOME/current.new" "$COTTA_HOME/current" 2>/dev/null \
  || mv -fh "$COTTA_HOME/current.new" "$COTTA_HOME/current" 2>/dev/null \
  || { rm -f "$COTTA_HOME/current"; mv "$COTTA_HOME/current.new" "$COTTA_HOME/current"; }
[ "$(readlink "$COTTA_HOME/current")" = "versions/$version" ] || fail "could not switch $COTTA_HOME/current to $version"
# Older versions go (each is about 200 MB): this one stays, and so does the one it replaces, which the daemon may
# still be running until it restarts and which is the way back.
removed=""
for dir in "$COTTA_HOME"/versions/*; do
  [ -d "$dir" ] || continue
  kept=${dir##*/}
  if [ "$kept" = "$version" ] || [ "$kept" = "$previous" ]; then continue; fi
  rm -rf "$dir"
  removed="$removed $kept"
done
[ -z "$removed" ] || say "Removed older versions:$removed"
ln -sf "$COTTA_HOME/current/bin/cotta" "$BIN_DIR/cotta"
cotta="$COTTA_HOME/current/bin/cotta"
say "Installed Cotta $("$cotta" --version) to $COTTA_HOME/versions/$version"

case ":${PATH}:" in
  *":$BIN_DIR:"*) ;;
  *) say "Add $BIN_DIR to your PATH to run \`cotta\` directly (or run $cotta)." ;;
esac

"$cotta" env detect || say "Continuing with this shell's PATH; run \`cotta env detect\` later."

if [ "$service" -eq 1 ]; then
  "$cotta" service install
else
  say "Skipped the service. Start the server with \`cotta service install\` or \`cotta start\`."
fi

if [ -z "$connect" ]; then
  # An upgrade of a registered machine has nothing left to do.
  if ! "$cotta" status --json 2>/dev/null | grep -q '"machineId":"'; then
    say "Next: \`cotta register\` links this machine to your Cotta account."
  fi
  exit 0
fi

# Direct connection for the app that gave this command: register (returns at once when already registered), then
# listen on the interface behind the address the app connects to, and wait for the app to pair.
"$cotta" register || fail "registration did not finish; run the same command again to continue"
set -- connect --listen "$connect"
[ -z "$port" ] || set -- "$@" --port "$port"
[ -z "$pair" ] || set -- "$@" --pair "$pair"
exec "$cotta" "$@"
