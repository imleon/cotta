#!/bin/sh
# Builds Cotta.app (Apple Silicon) from apps/desktop-rs and packs it two ways, into target/package:
#   Cotta-darwin-arm64.app.zip (+ .sha256)  what the app downloads to update itself (core/src/update.rs)
#   Cotta-<version>-arm64.dmg               for a first install
# The version is the repository's (package.json) unless COTTA_VERSION is set. The bundle is signed with
# COTTA_SIGN_IDENTITY (default "Cotta Local Signing", in the build runner's login Keychain); an update is only
# installed when it is signed with the same certificate as the running app. COTTA_TOOLING=1 builds in Rune's tooling,
# for the end-to-end tests (the Release workflow's e2e job). CARGO_TARGET_DIR is honoured, so a self-hosted runner can
# keep its build outside the checkout. Run by the Release workflow's desktop-rs job.
set -eu

here=$(cd "$(dirname "$0")/.." && pwd)
root=$(cd "$here/../.." && pwd)
version=${COTTA_VERSION:-$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$root/package.json" | head -1)}
identity=${COTTA_SIGN_IDENTITY:-Cotta Local Signing}
bundle_id=io.github.imleon.cotta.desktop
[ -n "$version" ] || { echo "No version found in package.json" >&2; exit 1; }

cd "$here"
features=
[ "${COTTA_TOOLING:-}" = 1 ] && features="--features tooling"
# shellcheck disable=SC2086
COTTA_VERSION="$version" cargo build --release --locked -p cotta-desktop $features

build=${CARGO_TARGET_DIR:-$here/target}
out="$here/target/package"
app="$out/Cotta.app"
rm -rf "$out"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$build/release/cotta" "$app/Contents/MacOS/cotta"
cat > "$app/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Cotta</string>
  <key>CFBundleDisplayName</key><string>Cotta</string>
  <key>CFBundleIdentifier</key><string>$bundle_id</string>
  <key>CFBundleExecutable</key><string>cotta</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
EOF
codesign --force --sign "$identity" "$app"
codesign --verify --deep --strict "$app"

cd "$out"
zip=Cotta-darwin-arm64.app.zip
ditto -c -k --keepParent Cotta.app "$zip"
shasum -a 256 "$zip" > "$zip.sha256"

dmg_root="$out/dmg"
mkdir -p "$dmg_root"
ditto Cotta.app "$dmg_root/Cotta.app"
ln -s /Applications "$dmg_root/Applications"
hdiutil create -quiet -volname Cotta -srcfolder "$dmg_root" -format UDZO "Cotta-$version-arm64.dmg"
rm -rf "$dmg_root"
ls -l "$out"
