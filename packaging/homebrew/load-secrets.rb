# Homebrew cask for Load Secrets.app (docs/electron-app.md §6.2, §9.3). Lives in our tap, not in this repository's
# build: copy it to the tap's Casks/ directory at each release.
#
# Placeholders, filled per release from .tmp-dist/app-release/<arch>/ (scripts/build-app.mjs):
#   version      package.json's version
#   sha256       `shasum -a 256 "Load Secrets-<version>-<arch>.zip"` for arm64 and x64 (the notarized, stapled zip)
#   url          where the release zips are published (open decision, §12.1: GitHub Releases or our own hosting)
#
# auto_updates: the app updates itself (Squirrel.Mac, §9.2), so `brew upgrade` leaves it alone and the `secrets` link
# into the bundle survives every update.
cask "load-secrets" do
  arch arm: "arm64", intel: "x64"

  version "0.5.0"
  sha256 arm:   "0000000000000000000000000000000000000000000000000000000000000000",
         intel: "0000000000000000000000000000000000000000000000000000000000000000"

  url "https://example.invalid/load-secrets/#{version}/Load%20Secrets-#{version}-#{arch}.zip"
  name "Load Secrets"
  desc "Locally encrypted secrets, injected into a process environment after Touch ID"
  homepage "https://example.invalid/load-secrets"

  auto_updates true
  depends_on macos: ">= :ventura"

  app "Load Secrets.app"
  binary "#{appdir}/Load Secrets.app/Contents/Resources/bin/secrets"

  # No zap stanza: ~/Library/Application Support/load-secrets holds the vault, which uninstalling must never delete.
end
