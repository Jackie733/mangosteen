#!/usr/bin/env bash
# One-command build, sign, install (or 7-day re-sign), and launch Mangosteen iOS app
# onto a paired physical iPhone over USB or same-Wi-Fi network.
#
# Usage:
#   ./scripts/install-ios-device.sh
#   ./scripts/install-ios-device.sh --device <UDID> --team <TEAM_ID> [--release] [--no-launch] [--regen]
#
# Environment overrides:
#   DEVICE_ID         Target iPhone UDID / CoreDevice UUID (auto-detected if omitted)
#   DEVELOPMENT_TEAM  Apple Development Team ID (auto-detected from Xcode accounts if omitted)
#   CONFIGURATION     Debug (default) or Release
#   DERIVED_DATA_PATH Custom DerivedData path (default: .build/ios-derived-data)

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IOS_DIR="$ROOT_DIR/apps/ios"
PROJ_PATH="$IOS_DIR/Mangosteen.xcodeproj"
BUNDLE_ID="dev.mangosteen.ios"

DEVICE_ID="${DEVICE_ID:-}"
DEVELOPMENT_TEAM="${DEVELOPMENT_TEAM:-}"
CONFIGURATION="${CONFIGURATION:-Debug}"
DERIVED_DATA_PATH="${DERIVED_DATA_PATH:-$ROOT_DIR/.build/ios-derived-data}"
LAUNCH_APP=1
FORCE_REGEN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    -d|--device)
      DEVICE_ID="$2"
      shift 2
      ;;
    -t|--team)
      DEVELOPMENT_TEAM="$2"
      shift 2
      ;;
    --release)
      CONFIGURATION="Release"
      shift
      ;;
    --debug)
      CONFIGURATION="Debug"
      shift
      ;;
    --no-launch)
      LAUNCH_APP=0
      shift
      ;;
    --regen)
      FORCE_REGEN=1
      shift
      ;;
    -h|--help)
      sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

# 1. Verify full Xcode toolchain
if ! xcodebuild -version >/dev/null 2>&1; then
  echo "Error: xcodebuild is unavailable. Run:" >&2
  echo "  sudo xcode-select -s /Applications/Xcode.app/Contents/Developer && sudo xcodebuild -license accept" >&2
  exit 1
fi

# 2. Auto-detect Apple Development Team ID from Xcode preferences if not provided
if [[ -z "$DEVELOPMENT_TEAM" ]]; then
  DEVELOPMENT_TEAM="$(python3 - <<'PY'
import plistlib, subprocess, sys
try:
    raw = subprocess.check_output(
        ["defaults", "export", "com.apple.dt.Xcode", "-"],
        stderr=subprocess.DEVNULL,
    )
    data = plistlib.loads(raw)
    teams_by_id = data.get("IDEProvisioningTeamByIdentifier", {})
    for teams in teams_by_id.values():
        if isinstance(teams, list):
            for t in teams:
                tid = t.get("teamID")
                if tid:
                    print(tid)
                    sys.exit(0)
except Exception:
    pass
PY
)"
fi

if [[ -z "$DEVELOPMENT_TEAM" ]]; then
  echo "Error: Could not auto-detect Apple Development Team ID." >&2
  echo "Sign in to Xcode Settings -> Accounts, or pass --team <TEAM_ID>." >&2
  exit 1
fi

# 3. Auto-detect paired physical iPhone (works over USB or same-Wi-Fi!)
if [[ -z "$DEVICE_ID" ]]; then
  DEVICE_INFO="$(python3 - <<'PY'
import json, subprocess, sys, tempfile, pathlib
with tempfile.TemporaryDirectory() as td:
    out = pathlib.Path(td) / "devices.json"
    subprocess.run(
        ["xcrun", "devicectl", "list", "devices", "--json-output", str(out)],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    data = json.loads(out.read_text())
    devices = data.get("result", {}).get("devices", [])
    physical = []
    for d in devices:
        hw = d.get("hardwareProperties", {})
        conn = d.get("connectionProperties", {})
        dp = d.get("deviceProperties", {})
        if hw.get("reality") != "physical" or hw.get("deviceType") != "iPhone":
            continue
        udid = hw.get("udid") or d.get("identifier")
        name = dp.get("name") or "iPhone"
        transport = conn.get("transportType") or "unknown"
        tunnel = conn.get("tunnelState") or ""
        pairing = conn.get("pairingState") or ""
        score = 0
        if pairing == "paired":
            score += 10
        if tunnel in ("connected", "available"):
            score += 5
        if transport == "wired":
            score += 2
        physical.append((score, udid, name, transport))
    if not physical:
        sys.exit(1)
    physical.sort(key=lambda item: item[0], reverse=True)
    _, udid, name, transport = physical[0]
    print(f"{udid}\t{name}\t{transport}")
PY
)" || true

  if [[ -z "$DEVICE_INFO" ]]; then
    echo "Error: No paired physical iPhone found." >&2
    echo "Connect your iPhone via USB or ensure it is on the same Wi-Fi network, then retry." >&2
    exit 1
  fi
  IFS=$'\t' read -r DEVICE_ID DEVICE_NAME DEVICE_TRANSPORT <<<"$DEVICE_INFO"
  echo "Target device: $DEVICE_NAME ($DEVICE_ID, $DEVICE_TRANSPORT)"
else
  echo "Target device: $DEVICE_ID"
fi
echo "Signing team:  $DEVELOPMENT_TEAM ($CONFIGURATION)"

# 4. Generate Mangosteen.xcodeproj from apps/ios/project.yml if missing or --regen passed
if [[ "$FORCE_REGEN" -eq 1 || ! -d "$PROJ_PATH" ]]; then
  echo "Generating Mangosteen.xcodeproj from apps/ios/project.yml..."
  if command -v xcodegen >/dev/null 2>&1; then
    (cd "$IOS_DIR" && xcodegen generate)
  else
    # Fallback using Ruby xcodeproj gem (bundled with Homebrew CocoaPods / Ruby)
    RUBY_BIN="/opt/homebrew/opt/ruby/bin/ruby"
    [[ -x "$RUBY_BIN" ]] || RUBY_BIN="$(command -v ruby)"
    COCOAPODS_LIBEXEC="$(ls -d /opt/homebrew/Cellar/cocoapods/*/libexec 2>/dev/null | tail -n 1 || true)"
    GEM_HOME="${COCOAPODS_LIBEXEC:-${GEM_HOME:-}}" "$RUBY_BIN" - "$IOS_DIR" "$DEVELOPMENT_TEAM" <<'RB'
require 'yaml'
require 'fileutils'
require 'xcodeproj'

ios_dir = ARGV.fetch(0)
team_id = ARGV.fetch(1)
spec = YAML.load_file(File.join(ios_dir, 'project.yml'))
target_spec = spec.fetch('targets').fetch('Mangosteen')

info_spec = target_spec.fetch('info')
info_rel_path = info_spec.fetch('path')
info_abs_path = File.join(ios_dir, info_rel_path)
FileUtils.mkdir_p(File.dirname(info_abs_path))
Xcodeproj::Plist.write_to_path(info_spec.fetch('properties'), info_abs_path)

proj_path = File.join(ios_dir, "#{spec.fetch('name')}.xcodeproj")
FileUtils.rm_rf(proj_path)
project = Xcodeproj::Project.new(proj_path)

deployment_target = spec.dig('options', 'deploymentTarget', 'iOS') || '27.0'
target = project.new_target(:application, 'Mangosteen', :ios, deployment_target)

base_settings = (target_spec.dig('settings', 'base') || {}).dup
base_settings['INFOPLIST_FILE'] = info_rel_path
base_settings['IPHONEOS_DEPLOYMENT_TARGET'] = deployment_target.to_s
base_settings['SDKROOT'] = 'iphoneos'
base_settings['SUPPORTED_PLATFORMS'] = 'iphoneos iphonesimulator'
base_settings['SUPPORTS_MACCATALYST'] = 'NO'
base_settings['CODE_SIGN_STYLE'] = 'Automatic'
base_settings['DEVELOPMENT_TEAM'] = team_id

target.build_configurations.each do |config|
  base_settings.each do |k, v|
    config.build_settings[k.to_s] = v.is_a?(TrueClass) ? 'YES' : (v.is_a?(FalseClass) ? 'NO' : v.to_s)
  end
  if config.name == 'Debug'
    config.build_settings['SWIFT_OPTIMIZATION_LEVEL'] = '-Onone'
    config.build_settings['SWIFT_ACTIVE_COMPILATION_CONDITIONS'] = 'DEBUG'
    config.build_settings['DEBUG_INFORMATION_FORMAT'] = 'dwarf'
  else
    config.build_settings['SWIFT_OPTIMIZATION_LEVEL'] = '-O'
    config.build_settings['DEBUG_INFORMATION_FORMAT'] = 'dwarf-with-dsym'
  end
end

project.build_configurations.each do |config|
  config.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = deployment_target.to_s
  config.build_settings['SWIFT_VERSION'] = (base_settings['SWIFT_VERSION'] || '6.0').to_s
end

sources_root = File.join(ios_dir, 'Targets/MangosteenApp/Sources')
sources_group = project.main_group.new_group('Targets', 'Targets')
                       .new_group('MangosteenApp', 'MangosteenApp')
                       .new_group('Sources', 'Sources')

def add_directory_files(dir, group, target)
  Dir.children(dir).sort.each do |entry|
    next if entry.start_with?('.')
    full = File.join(dir, entry)
    if File.directory?(full)
      sub = group.new_group(entry, entry)
      add_directory_files(full, sub, target)
    elsif entry.end_with?('.swift')
      file_ref = group.new_file(entry)
      target.source_build_phase.add_file_reference(file_ref, true)
    end
  end
end

add_directory_files(sources_root, sources_group, target)

app_group = project.main_group['Targets']['MangosteenApp']
app_group.new_file('Info.plist')

resources_dir = File.join(ios_dir, 'Targets/MangosteenApp/Resources')
if Dir.exist?(resources_dir)
  res_group = app_group.new_group('Resources', 'Resources')
  xcassets = File.join(resources_dir, 'Assets.xcassets')
  if Dir.exist?(xcassets)
    assets_ref = res_group.new_file('Assets.xcassets')
    target.resources_build_phase.add_file_reference(assets_ref, true)
  end
end

(spec['packages'] || {}).each do |pkg_name, pkg_cfg|
  pkg_ref = project.new(Xcodeproj::Project::Object::XCLocalSwiftPackageReference)
  pkg_ref.relative_path = pkg_cfg.fetch('path')
  project.root_object.package_references << pkg_ref

  prod_dep = project.new(Xcodeproj::Project::Object::XCSwiftPackageProductDependency)
  prod_dep.product_name = pkg_name
  target.package_product_dependencies << prod_dep

  build_file = project.new(Xcodeproj::Project::Object::PBXBuildFile)
  build_file.product_ref = prod_dep
  target.frameworks_build_phase.files << build_file
end

scheme = Xcodeproj::XCScheme.new
scheme.add_build_target(target)
scheme.set_launch_target(target)
scheme.save_as(proj_path, 'Mangosteen', true)
project.save
RB
  fi
fi

# 5. Build, sign (auto-refreshing 7-day Personal Team provisioning profile), and install
echo "Building Mangosteen.app ($CONFIGURATION)..."
xcodebuild \
  -project "$PROJ_PATH" \
  -scheme Mangosteen \
  -configuration "$CONFIGURATION" \
  -destination "platform=iOS,id=$DEVICE_ID" \
  -derivedDataPath "$DERIVED_DATA_PATH" \
  -allowProvisioningUpdates \
  CODE_SIGN_STYLE=Automatic \
  DEVELOPMENT_TEAM="$DEVELOPMENT_TEAM" \
  build

APP_PATH="$DERIVED_DATA_PATH/Build/Products/${CONFIGURATION}-iphoneos/Mangosteen.app"
if [[ ! -d "$APP_PATH" ]]; then
  echo "Error: Built app not found at $APP_PATH" >&2
  exit 1
fi

echo "Installing onto device $DEVICE_ID..."
xcrun devicectl device install app --device "$DEVICE_ID" "$APP_PATH"

if [[ "$LAUNCH_APP" -eq 1 ]]; then
  echo "Launching $BUNDLE_ID..."
  xcrun devicectl device process launch --device "$DEVICE_ID" --terminate-existing "$BUNDLE_ID"
fi

echo "Done! Mangosteen is installed and refreshed for 7 days."
