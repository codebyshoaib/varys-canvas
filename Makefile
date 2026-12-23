# Varys Canvas: build the web app, then the binary that embeds it.
BIN := $(HOME)/.local/bin/vcanvas
UNIT := $(HOME)/.config/systemd/user/varys-canvas.service

.PHONY: all web build test check hooks e2e notices install seed clean

all: build

web:
	cd web && npm ci --no-audit --no-fund && npm run build

build: web
	touch src/server.rs   # re-embed web/dist
	cargo build --release

test: web check
	cargo test

# Nobody's own files in the repository (needs only node and git).
check:
	node scripts/check-public.mjs

# Run once in a clone you push from: checks every push the same way.
hooks:
	sh scripts/install-hooks.sh

e2e: build
	cd web && VCANVAS_BIN=$(CURDIR)/target/release/vcanvas npm run e2e

# After a dependency changes: writes THIRD_PARTY.md from what is installed.
notices:
	cd web && node notices/make.mjs

install: build
	install -D -m 0755 target/release/vcanvas $(BIN)
	mkdir -p $(dir $(UNIT))
	printf '%s\n' \
	  '[Unit]' \
	  'Description=Varys Canvas (notes and boards on 127.0.0.1:8776)' \
	  '' \
	  '[Service]' \
	  'ExecStart=$(BIN) serve --port 8776' \
	  'Restart=on-failure' \
	  'RestartSec=3' \
	  '' \
	  '[Install]' \
	  'WantedBy=default.target' > $(UNIT)
	systemctl --user daemon-reload
	systemctl --user enable varys-canvas
	systemctl --user restart varys-canvas

seed:
	$(BIN) seed

clean:
	cargo clean
	rm -rf web/dist
