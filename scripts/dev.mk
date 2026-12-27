# Build only stale native code for the local Mac. Electron runs directly from npm.
export ARCHS := $(shell uname -m)
export CODESIGN_IDENTITY := -

.PHONY: all
all: native/helper/bin/locket-helper native/app-addon/bin/activation-$(ARCHS).node

native/helper/bin/locket-helper: native/helper/build.sh native/helper/Info.plist $(wildcard native/helper/Sources/*.swift)
	@echo 'Building $@…'
	bash $< >/dev/null

native/app-addon/bin/activation-$(ARCHS).node: native/app-addon/build.sh native/app-addon/activation.m
	@echo 'Building $@…'
	bash $< >/dev/null
