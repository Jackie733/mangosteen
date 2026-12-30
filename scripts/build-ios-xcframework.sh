#!/usr/bin/env bash
set -euo pipefail

# Build MangosteenCoreFFI.xcframework + Swift Package wrapper for iOS Swift 6.
# iOS ONLY (no Android / Kotlin). Must be executed on macOS with Xcode & rustup installed.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

PROFILE="release"
INCLUDE_X86_64_SIM="${INCLUDE_X86_64_SIM:-0}"
AUTO_INSTALL_TARGETS="${AUTO_INSTALL_TARGETS:-0}"
OUT_DIR="${OUT_DIR:-${REPO_ROOT}/apps/ios/Packages/MangosteenCoreFFI}"
IOS_DEPLOYMENT_TARGET="${IPHONEOS_DEPLOYMENT_TARGET:-18.0}"

usage() {
  cat <<'EOF'
Usage: scripts/build-ios-xcframework.sh [options]

Builds crates/mgs-ffi for iOS device (aarch64-apple-ios) and iOS Simulator
(aarch64-apple-ios-sim, plus optional x86_64-apple-ios), generates Swift bindings
via the workspace uniffi-bindgen binary, and packages MangosteenCoreFFI.xcframework
alongside a Swift 6 SwiftPM package.

Options:
  --debug                 Build debug libraries instead of release
  --release               Build release libraries (default)
  --include-x86-64-sim    Also compile x86_64-apple-ios and lipo a universal simulator slice
  --auto-install-targets  Run `rustup target add` automatically if an iOS target is missing
  --out-dir <path>        Output SwiftPM package directory
                          (default: apps/ios/Packages/MangosteenCoreFFI)
  -h, --help              Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --debug)
      PROFILE="debug"
      shift
      ;;
    --release)
      PROFILE="release"
      shift
      ;;
    --include-x86-64-sim)
      INCLUDE_X86_64_SIM="1"
      shift
      ;;
    --auto-install-targets)
      AUTO_INSTALL_TARGETS="1"
      shift
      ;;
    --out-dir)
      if [[ $# -lt 2 ]]; then
        echo "error: --out-dir requires a path argument" >&2
        exit 1
      fi
      OUT_DIR="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "error: scripts/build-ios-xcframework.sh must be run on macOS (Xcode required)." >&2
  exit 1
fi

for cmd in cargo rustup xcodebuild lipo; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "error: required tool not found in PATH: ${cmd}" >&2
    exit 1
  fi
done

TARGETS=("aarch64-apple-ios" "aarch64-apple-ios-sim")
if [[ "${INCLUDE_X86_64_SIM}" == "1" ]]; then
  TARGETS+=("x86_64-apple-ios")
fi

INSTALLED_TARGETS="$(rustup target list --installed)"
MISSING_TARGETS=""
for target in "${TARGETS[@]}"; do
  if ! grep -qx "${target}" <<<"${INSTALLED_TARGETS}"; then
    MISSING_TARGETS="${MISSING_TARGETS:+${MISSING_TARGETS} }${target}"
  fi
done

if [[ -n "${MISSING_TARGETS}" ]]; then
  # shellcheck disable=SC2086
  if [[ "${AUTO_INSTALL_TARGETS}" == "1" ]]; then
    echo "==> Installing missing Rust targets: ${MISSING_TARGETS}"
    rustup target add ${MISSING_TARGETS}
  else
    echo "error: missing Rust targets: ${MISSING_TARGETS}" >&2
    echo "Run: rustup target add ${MISSING_TARGETS}" >&2
    echo "Or re-run with --auto-install-targets." >&2
    exit 1
  fi
fi

STAGING_DIR="$(mktemp -d "${TMPDIR:-/tmp}/mgs-ffi-ios.XXXXXX")"
cleanup() {
  rm -rf "${STAGING_DIR}"
}
trap cleanup EXIT

cd "${REPO_ROOT}"

export IPHONEOS_DEPLOYMENT_TARGET="${IOS_DEPLOYMENT_TARGET}"

echo "==> Building mgs-ffi (${PROFILE}, --lib --no-default-features) for iOS targets"
for target in "${TARGETS[@]}"; do
  if [[ "${PROFILE}" == "release" ]]; then
    echo "    -> cargo build -p mgs-ffi --lib --no-default-features --target ${target} --release"
    cargo build -p mgs-ffi --lib --no-default-features --target "${target}" --release
  else
    echo "    -> cargo build -p mgs-ffi --lib --no-default-features --target ${target}"
    cargo build -p mgs-ffi --lib --no-default-features --target "${target}"
  fi
done

DEVICE_LIB="${REPO_ROOT}/target/aarch64-apple-ios/${PROFILE}/libmgs_ffi.a"
SIM_ARM64_LIB="${REPO_ROOT}/target/aarch64-apple-ios-sim/${PROFILE}/libmgs_ffi.a"
SIM_LIB="${SIM_ARM64_LIB}"

if [[ "${INCLUDE_X86_64_SIM}" == "1" ]]; then
  SIM_X86_64_LIB="${REPO_ROOT}/target/x86_64-apple-ios/${PROFILE}/libmgs_ffi.a"
  SIM_LIB="${STAGING_DIR}/libmgs_ffi_sim_universal.a"
  echo "==> Creating universal iOS Simulator static library (arm64 + x86_64)"
  lipo -create "${SIM_ARM64_LIB}" "${SIM_X86_64_LIB}" -output "${SIM_LIB}"
fi

echo "==> Generating Swift bindings via workspace uniffi-bindgen"
BINDGEN_OUT="${STAGING_DIR}/bindings"
mkdir -p "${BINDGEN_OUT}"

# Build host cdylib for metadata inspection so uniffi-bindgen works across all Xcode/Rust versions.
cargo build -p mgs-ffi --lib
HOST_DYLIB="${REPO_ROOT}/target/debug/libmgs_ffi.dylib"
if [[ ! -f "${HOST_DYLIB}" ]]; then
  echo "error: expected host cdylib not found at ${HOST_DYLIB}" >&2
  exit 1
fi

cargo run -p mgs-ffi --bin uniffi-bindgen -- generate \
  --library "${HOST_DYLIB}" \
  --config "${REPO_ROOT}/crates/mgs-ffi/uniffi.toml" \
  --language swift \
  --out-dir "${BINDGEN_OUT}"

SWIFT_FILE="${BINDGEN_OUT}/MangosteenCoreFFI.swift"
HEADER_FILE="${BINDGEN_OUT}/mgs_ffiFFI.h"
MODULEMAP_FILE="${BINDGEN_OUT}/mgs_ffiFFI.modulemap"

for required_file in "${SWIFT_FILE}" "${HEADER_FILE}" "${MODULEMAP_FILE}"; do
  if [[ ! -f "${required_file}" ]]; then
    echo "error: expected generated UniFFI file missing: ${required_file}" >&2
    ls -la "${BINDGEN_OUT}" >&2
    exit 1
  fi
done

HEADERS_DIR="${STAGING_DIR}/headers"
mkdir -p "${HEADERS_DIR}"
cp "${HEADER_FILE}" "${HEADERS_DIR}/mgs_ffiFFI.h"
cp "${MODULEMAP_FILE}" "${HEADERS_DIR}/module.modulemap"

XCFRAMEWORK_STAGING="${STAGING_DIR}/MangosteenCoreFFI.xcframework"
echo "==> Packaging MangosteenCoreFFI.xcframework"
xcodebuild -create-xcframework \
  -library "${DEVICE_LIB}" -headers "${HEADERS_DIR}" \
  -library "${SIM_LIB}" -headers "${HEADERS_DIR}" \
  -output "${XCFRAMEWORK_STAGING}"

echo "==> Installing SwiftPM package to ${OUT_DIR}"
mkdir -p "${OUT_DIR}/Sources/MangosteenCoreFFI"
rm -rf "${OUT_DIR}/MangosteenCoreFFI.xcframework"
cp -R "${XCFRAMEWORK_STAGING}" "${OUT_DIR}/MangosteenCoreFFI.xcframework"
cp "${SWIFT_FILE}" "${OUT_DIR}/Sources/MangosteenCoreFFI/MangosteenCoreFFI.swift"

cat > "${OUT_DIR}/Package.swift" <<'EOF'
// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "MangosteenCoreFFI",
    platforms: [
        .iOS(.v18),
    ],
    products: [
        .library(
            name: "MangosteenCoreFFI",
            targets: ["MangosteenCoreFFI"]
        ),
    ],
    targets: [
        .binaryTarget(
            name: "MangosteenCoreFFIBinary",
            path: "MangosteenCoreFFI.xcframework"
        ),
        .target(
            name: "MangosteenCoreFFI",
            dependencies: ["MangosteenCoreFFIBinary"],
            path: "Sources/MangosteenCoreFFI"
        ),
    ]
)
EOF

echo "==> Done!"
echo "    XCFramework:   ${OUT_DIR}/MangosteenCoreFFI.xcframework"
echo "    Swift wrapper: ${OUT_DIR}/Sources/MangosteenCoreFFI/MangosteenCoreFFI.swift"
echo "    SwiftPM file:  ${OUT_DIR}/Package.swift"
