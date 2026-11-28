# Homebrew cask for Locket.app (docs/electron-app.md §6.2, §9.3). Lives in our tap, not in this repository's
# build: copy it to the tap's Casks/ directory at each release.
#
# Placeholders, filled per release from .tmp-dist/app-release/<arch>/ (scripts/build-app.mjs):
#   version      package.json's version
#   sha256       `shasum -a 256 "Locket-<version>-<arch>.zip"` for arm64 and x64 (the notarized, stapled zip)
#   url          where the release zips are published (open decision, §12.1: GitHub Releases or our own hosting)
#
# auto_updates: the app updates itself (Squirrel.Mac, §9.2), so `brew upgrade` leaves it alone and the `locket` link
# into the bundle survives every update.
cask "locket" do
  arch arm: "arm64", intel: "x64"

  version "0.5.0"
  sha256 arm:   "0000000000000000000000000000000000000000000000000000000000000000",
         intel: "0000000000000000000000000000000000000000000000000000000000000000"

  url "https://example.invalid/locket/#{version}/Locket-#{version}-#{arch}.zip"
  name "Locket"
  desc "Locally encrypted secrets, injected into a process environment after Touch ID"
  homepage "https://example.invalid/locket"

  auto_updates true
  # Homebrew declares the major release here. Locket.app requires Ventura 13.5 or later.
  depends_on macos: ">= :ventura"

  app "Locket.app"
  binary "#{appdir}/Locket.app/Contents/Resources/bin/locket"

  # No zap stanza: ~/Library/Application Support/locket holds the vault, which uninstalling must never delete.
end
