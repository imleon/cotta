#!/bin/sh
# Builds the Rust daemon's tarball for the platform this runs on, in the layout apps/daemon/install.sh installs:
#   cotta-<version>-<platform>/bin/cotta   (the daemon, its CLI, and the shim as `cotta shim`)
# into <out> (default dist-rs), with its sha256. The version is the repository's (package.json) unless COTTA_VERSION
# is set: the same as the app built from this commit, so the app finds the daemon up to date. RUST_TARGET builds for
# that target (the release builds Linux for musl: static, whatever the machine's glibc).
# Usage: crates/cotta-daemon/scripts/package.sh [out]
set -eu
root=$(cd "$(dirname "$0")/../../.." && pwd)
out=${1:-$root/dist-rs}
version=${COTTA_VERSION:-$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$root/package.json" | head -1)}
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) platform=darwin-arm64 ;;
  Linux-x86_64) platform=linux-x64 ;;
  Linux-aarch64) platform=linux-arm64 ;;
  *) echo "Unsupported platform: $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac
if [ -n "${RUST_TARGET:-}" ]; then
  COTTA_VERSION="$version" cargo build --release --locked --manifest-path "$root/crates/Cargo.toml" -p cotta-daemon --bin cotta --target "$RUST_TARGET"
  built_binary="$root/crates/target/$RUST_TARGET/release/cotta"
else
  COTTA_VERSION="$version" cargo build --release --locked --manifest-path "$root/crates/Cargo.toml" -p cotta-daemon --bin cotta
  built_binary="$root/crates/target/release/cotta"
fi
name="cotta-$version-$platform"
work=$(mktemp -d "${TMPDIR:-/tmp}/cotta-package.XXXXXX")
trap 'rm -rf "$work"' EXIT INT TERM
mkdir -p "$work/$name/bin" "$out"
cp "$built_binary" "$work/$name/bin/cotta"
built=$("$work/$name/bin/cotta" --version)
[ "$built" = "$version" ] || { echo "bin/cotta says $built, not $version" >&2; exit 1; }
tar -czf "$out/$name.tar.gz" -C "$work" "$name"
(cd "$out" && if command -v sha256sum >/dev/null 2>&1; then sha256sum "$name.tar.gz"; else shasum -a 256 "$name.tar.gz"; fi) > "$out/$name.tar.gz.sha256"
echo "$out/$name.tar.gz"
