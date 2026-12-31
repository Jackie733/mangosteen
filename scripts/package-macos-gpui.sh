#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="$REPO_ROOT/dist/macos"
APP_NAME="Mangosteen.app"
APP_DIR="$DIST_DIR/$APP_NAME"
CARGO_VERSION="$(sed -n 's/^version = "\([^"]*\)"/\1/p' "$REPO_ROOT/apps/desktop-gpui/Cargo.toml" | head -n 1)"
VERSION="${MANGOSTEEN_BUILD_VERSION:-${CARGO_VERSION:-1.4.0}}"
ARCH="$(uname -m)"
DMG_PATH="$DIST_DIR/Mangosteen-${VERSION}-${ARCH}.dmg"
SKIP_BUILD=0

for arg in "$@"; do
  case "$arg" in
    --skip-build) SKIP_BUILD=1 ;;
    -h|--help)
      echo "Usage: $0 [--skip-build]"
      echo "Builds and packages mangosteen-desktop (.app + .dmg), mgs, and mgs-relay into dist/macos/."
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

cd "$REPO_ROOT"

if [ "$SKIP_BUILD" -eq 0 ]; then
  echo "==> [1/5] Building Release binaries (mangosteen-desktop, mgs, mgs-relay)..."
  export MANGOSTEEN_BUILD_VERSION="${MANGOSTEEN_BUILD_VERSION:-$VERSION}"
  export MANGOSTEEN_GIT_COMMIT="${MANGOSTEEN_GIT_COMMIT:-$(git rev-parse --short=12 HEAD 2>/dev/null || true)}"
  export MANGOSTEEN_BUILD_TIME="${MANGOSTEEN_BUILD_TIME:-$(date -u +"%Y-%m-%dT%H:%M:%SZ")}"
  cargo build --release -p mgs-desktop --bin mangosteen-desktop -p mgs-cli --bin mgs -p mgs-relay --bin mgs-relay
else
  echo "==> [1/5] Skipping cargo build (--skip-build)..."
fi

echo "==> [2/5] Assembling macOS .app bundle at $APP_DIR..."
rm -rf "$DIST_DIR"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources/seed" "$APP_DIR/Contents/Resources/vendor"

cp "$REPO_ROOT/target/release/mangosteen-desktop" "$APP_DIR/Contents/MacOS/mangosteen-desktop"
chmod +x "$APP_DIR/Contents/MacOS/mangosteen-desktop"

cp "$REPO_ROOT/target/release/mgs" "$APP_DIR/Contents/Resources/seed/mgs-seed"
chmod +x "$APP_DIR/Contents/Resources/seed/mgs-seed"

cp "$REPO_ROOT/apps/desktop-gpui/assets/icons/icon.icns" "$APP_DIR/Contents/Resources/icon.icns"
cp "$REPO_ROOT/apps/desktop-gpui/assets/vendor/chart.umd.min.js" "$APP_DIR/Contents/Resources/vendor/chart.umd.min.js"
cp "$REPO_ROOT/apps/desktop-gpui/assets/vendor/mermaid.min.js" "$APP_DIR/Contents/Resources/vendor/mermaid.min.js"

cat > "$APP_DIR/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>Mangosteen</string>
  <key>CFBundleExecutable</key>
  <string>mangosteen-desktop</string>
  <key>CFBundleIconFile</key>
  <string>icon.icns</string>
  <key>CFBundleIdentifier</key>
  <string>com.mangosteen.desktop</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Mangosteen</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${VERSION}</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key>
  <true/>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleTypeRole</key>
      <string>Editor</string>
      <key>CFBundleURLName</key>
      <string>com.mangosteen.desktop</string>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>mangosteen</string>
      </array>
    </dict>
  </array>
</dict>
</plist>
EOF

plutil -lint "$APP_DIR/Contents/Info.plist"

echo "==> [3/5] Ad-hoc code signing .app bundle..."
codesign --force --deep --sign - "$APP_DIR"
codesign --verify --deep --strict --verbose=2 "$APP_DIR"

echo "==> [4/5] Creating compressed macOS DMG at $DMG_PATH..."
DMG_STAGE="$(mktemp -d)"
trap 'rm -rf "$DMG_STAGE"' EXIT
cp -R "$APP_DIR" "$DMG_STAGE/$APP_NAME"
ln -s /Applications "$DMG_STAGE/Applications"
hdiutil create -volname "Mangosteen" -srcfolder "$DMG_STAGE" -ov -format UDZO "$DMG_PATH"

echo "==> [5/5] Copying standalone CLI & Relay binaries and writing SHA256SUMS..."
cp "$REPO_ROOT/target/release/mgs" "$DIST_DIR/mgs"
cp "$REPO_ROOT/target/release/mgs-relay" "$DIST_DIR/mgs-relay"
chmod +x "$DIST_DIR/mgs" "$DIST_DIR/mgs-relay"

(
  cd "$DIST_DIR"
  shasum -a 256 "Mangosteen-${VERSION}-${ARCH}.dmg" mgs mgs-relay > SHA256SUMS.txt
)

echo "Packaged macOS artifacts:"
ls -lh "$DIST_DIR"
