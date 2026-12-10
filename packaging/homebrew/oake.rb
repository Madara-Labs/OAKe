# Homebrew Formula for OAKe CLI
# Publish in a tap repo (e.g. Madara-Labs/homebrew-tap -> Formula/oake.rb)
# Install via: brew install madara-labs/tap/oake
class Oake < Formula
  desc "Local-first cryptographic provenance CLI (Ed25519 + RFC 3161 + OpenTimestamps)"
  homepage "https://github.com/Madara-Labs/OAKe"
  url "https://github.com/Madara-Labs/OAKe/archive/refs/tags/v0.1.4.tar.gz"
  # Replace with `shasum -a 256 v0.1.2.tar.gz` when cutting the release tag
  sha256 "REPLACE_WITH_RELEASE_TARBALL_SHA256"
  license "Apache-2.0"

  depends_on "rust" => :build
  depends_on "openssl@3"

  def install
    system "cargo", "install", *std_cargo_args(path: "crates/oake-cli", root: libexec)

    (bin/"oake").write <<~EOS
      #!/usr/bin/env bash
      export OAKE_OPENSSL="${OAKE_OPENSSL:-#{Formula["openssl@3"].opt_bin}/openssl}"
      exec "#{libexec}/bin/oake" "$@"
    EOS
  end

  test do
    assert_match "OAKe Local-First Provenance CLI", shell_output("#{bin}/oake --help")
  end
end
