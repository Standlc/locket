# Homebrew cask for Locket.app (docs/electron-app.md §6.2, §9.3). Lives in our tap, not in this repository's
# build: copy it to the tap's Casks/ directory at each release.
#
# Placeholders, filled per release from .tmp-dist/app-release/<arch>/ (scripts/build-app.mjs):
#   version      package.json's version
#   sha256       `shasum -a 256 "Locket-<version>-<arch>.dmg"` for each signed and notarized disk image
#   url          adjust the tag if publishing without the leading v
cask "locket" do
  arch arm: "arm64", intel: "x64"

  version "0.5.0"
  sha256 arm:   "0000000000000000000000000000000000000000000000000000000000000000",
         intel: "0000000000000000000000000000000000000000000000000000000000000000"

  url "https://github.com/Standlc/locket/releases/download/v#{version}/Locket-#{version}-#{arch}.dmg"
  name "Locket"
  desc "Locally encrypted secrets, injected into a process environment after Touch ID"
  homepage "https://github.com/Standlc/locket"

  auto_updates true
  # Homebrew declares the major release here. Locket.app requires Ventura 13.5 or later.
  depends_on macos: ">= :ventura"

  app "Locket.app"
  binary "#{appdir}/Locket.app/Contents/Resources/bin/locket"

  # No zap stanza: ~/Library/Application Support/locket holds the vault, which uninstalling must never delete.
end
