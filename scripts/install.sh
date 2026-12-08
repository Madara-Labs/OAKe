#!/usr/bin/env sh
# Universal installer for the native OAKe CLI (macOS & Linux).
# Downloads the matching prebuilt binary from GitHub Releases and verifies its SHA-256
# digest against SHA256SUMS.txt before installing.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/Madara-Labs/OAKe/main/scripts/install.sh | sh
#   OAKE_VERSION=v0.1.2 OAKE_INSTALL_DIR=/usr/local/bin sh scripts/install.sh
set -eu

REPO="${OAKE_RELEASE_REPO:-Madara-Labs/OAKe}"
INSTALL_DIR="${OAKE_INSTALL_DIR:-$HOME/.local/bin}"

os="$(uname -s)"
arch="$(uname -m)"

case "${os}:${arch}" in
  Darwin:arm64|Darwin:aarch64) target="aarch64-apple-darwin" ;;
  Darwin:x86_64)               target="x86_64-apple-darwin" ;;
  Linux:x86_64|Linux:amd64)    target="x86_64-unknown-linux-gnu" ;;
  *)
    echo "error: no prebuilt OAKe binary for ${os}/${arch}." >&2
    echo "Install from source with Rust instead: cargo install oake-cli" >&2
    exit 1
    ;;
esac

if [ -n "${OAKE_VERSION:-}" ]; then
  tag="$OAKE_VERSION"
  case "$tag" in
    v*) ;;
    *) tag="v$tag" ;;
  esac
else
  tag="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" | sed -n 's/.*"tag_name":[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  if [ -z "$tag" ]; then
    echo "error: could not determine latest release tag from GitHub" >&2
    exit 1
  fi
fi

asset="oake-cli-${target}.tar.gz"
base_url="https://github.com/${REPO}/releases/download/${tag}"
tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT INT TERM

echo "Downloading OAKe ${tag} (${target})..."
curl -fsSL "${base_url}/SHA256SUMS.txt" -o "${tmp_dir}/SHA256SUMS.txt"
curl -fsSL "${base_url}/${asset}" -o "${tmp_dir}/${asset}"

expected="$(awk -v file="$asset" '$2 == file || $2 == "*"file { print tolower($1); exit }' "${tmp_dir}/SHA256SUMS.txt")"
if [ -z "$expected" ]; then
  echo "error: ${asset} not found in SHA256SUMS.txt" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  actual="$(sha256sum "${tmp_dir}/${asset}" | awk '{ print tolower($1) }')"
elif command -v shasum >/dev/null 2>&1; then
  actual="$(shasum -a 256 "${tmp_dir}/${asset}" | awk '{ print tolower($1) }')"
else
  echo "error: neither sha256sum nor shasum is installed; refusing unverified install" >&2
  exit 1
fi

if [ "$actual" != "$expected" ]; then
  echo "error: SHA-256 mismatch for ${asset} (expected ${expected}, got ${actual})" >&2
  exit 1
fi

tar -xzf "${tmp_dir}/${asset}" -C "$tmp_dir"
mkdir -p "$INSTALL_DIR"
install -m 0755 "${tmp_dir}/oake" "${INSTALL_DIR}/oake"
echo "Installed oake to ${INSTALL_DIR}/oake"

case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    echo "Add ${INSTALL_DIR} to your PATH:"
    echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    ;;
esac
