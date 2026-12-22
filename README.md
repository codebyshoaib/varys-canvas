# Varys Canvas

Local Excalidraw whiteboards, organised into **folders → canvases → pages**, that people and AI
agents can both draw on.

One Rust binary, `vcanvas`, serves the app at **http://127.0.0.1:8776** and gives agents the same
boards from the command line. Boards are plain `.excalidraw` files under `~/varys-canvases/`,
with their own local git history. Nothing leaves the computer: Excalidraw and its fonts are built
into the binary. There is no CDN, no remote and no telemetry.

It was built as the whiteboard for [Varys](#about-varys), an agent orchestrator, but it runs on
its own.

![A board in Varys Canvas: the sidebar of folders, canvases and pages, and a sample task-flow diagram](docs/screenshots/board.png)

## What you get

- **Folders, canvases and pages.** Group boards the way tldraw groups pages, with search,
  recent pages, drag to move, and a ⋯ menu (Rename, Move to…, Duplicate, Delete) on every row.
- **Autosave and history.** A change is saved to disk about a second after you make it. Changes
  are committed to a local git repository after a quiet minute. Deleted pages stay in git.
- **Agents draw too.** `vcanvas page` adds a page from simple element skeletons (boxes, labels,
  arrows). An agent can't overwrite a page that a person edited unless it passes `--force`.
- **Safe when both edit at once.** If an agent rewrites the page you have open while you have
  unsaved edits, you choose: Keep mine, Take theirs, or Keep both.
- **Export** to PNG, SVG (fonts inlined, so no outside links) or `.excalidraw`.
- **Works on a phone** over Tailscale serve. The sidebar becomes a drawer.

| An agent changed the open page | On a phone |
| --- | --- |
| ![The conflict prompt: Keep mine, Take theirs, or Keep both](docs/screenshots/conflict.png) | ![The sidebar as a drawer on a narrow screen](docs/screenshots/phone.png) |

## Install

Requirements: Linux with `systemd --user`, Rust (stable, via [rustup](https://rustup.rs)),
Node.js 18 or later with npm (to build the front end), `git`, and Google Chrome (for agent
skeletons and exports; the app itself works without it).

```sh
git clone https://github.com/codebyshoaib/varys-canvas.git
cd varys-canvas
make install      # builds the web app and the binary, installs ~/.local/bin/vcanvas,
                  # and enables a systemd --user service on 127.0.0.1:8776
vcanvas seed      # optional: starting folders and a sample board (safe to run again)
```

Then open http://127.0.0.1:8776.

To build without installing, run `make build`. The binary is `target/release/vcanvas`. Run it
yourself with `vcanvas serve --port 8776`.

### The service

`make install` writes `~/.config/systemd/user/varys-canvas.service`:

```ini
[Unit]
Description=Varys Canvas (Excalidraw boards on 127.0.0.1:8776)

[Service]
ExecStart=/home/you/.local/bin/vcanvas serve --port 8776
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

```sh
systemctl --user status varys-canvas
systemctl --user restart varys-canvas
journalctl --user -u varys-canvas -f
```

The service starts when you log in. To keep it running after you log out, run
`loginctl enable-linger $USER`.

### On a phone (optional, Tailscale)

```sh
tailscale serve --bg --https=443 --set-path /canvas http://127.0.0.1:8776
```

The app is then at `https://<this-machine>.<tailnet>.ts.net/canvas/`. It only answers requests
for `127.0.0.1` or `localhost`. Through Tailscale serve, it only answers the machine owner's
tailnet login (the `Tailscale-User-Login` header). It refuses any other proxied request. Don't
use Tailscale Funnel: that would put it on the public internet.

## The `vcanvas` CLI

```sh
vcanvas ls                                   # every folder and canvas
vcanvas ls "Varys/Varys task flow"           # its pages, who edited each and when
vcanvas new "Projects/Release plan"          # a canvas (folders are made as needed)
vcanvas page "Projects/Release plan" "Week 1" --from skeleton.json   # add a page
vcanvas write "Projects/Release plan/Week 1" --from skeleton.json    # replace a page
vcanvas export "Projects/Release plan/Week 1" --png -o week1.png     # or --svg
vcanvas link "Projects/Release plan/Week 1"  # the URL to open it
vcanvas serve --port 8776                    # run the app
vcanvas seed                                 # starting folders and the sample board
```

Paths are `Folder/…/Canvas/Page`. Titles match without regard to case, and so do their file
names. `vcanvas --help` and `vcanvas <command> --help` list every option.

## For agents

The CLI doesn't need the service. `page`, `write` and `export` start a temporary server on a
random `127.0.0.1` port and do the work in headless Chrome, in about 1–2 s, so an agent can draw
even when the app isn't running.

`--from` takes a file, or `-` for stdin. The file holds Excalidraw element skeletons: an array,
or `{"elements": [...]}`. A full `.excalidraw` file is also accepted.

```json
[
  {"type": "text", "id": "title", "x": 0, "y": -90, "text": "Release plan", "fontSize": 32},
  {"type": "rectangle", "id": "plan", "x": 0, "y": 0, "width": 210, "height": 110,
   "strokeColor": "#1971c2", "backgroundColor": "#e7f5ff", "label": {"text": "Plan\na planner writes"}},
  {"type": "diamond", "id": "ok", "x": 320, "y": -35, "width": 240, "height": 180, "label": {"text": "Approve?"}},
  {"type": "arrow", "id": "a1", "x": 210, "y": 55, "start": {"id": "plan"}, "end": {"id": "ok"}, "label": {"text": "next"}}
]
```

- Shapes: `rectangle`, `ellipse` and `diamond`, each with an `id` and an optional `label`. Also
  `text`, and `arrow`s bound with `start`/`end` ids. An arrow can have `points` for a bend and
  `strokeStyle: "dashed"`.
- Coordinates: x goes right, y goes down. Text uses the hand-drawn font unless `fontFamily` says
  otherwise.
- Rule: **add a page; don't rewrite a page a person edited.** `write` refuses such a page unless
  you pass `--force`. Use `--force` only when that person asked for the change.

A line for an agent's instructions (for example `CLAUDE.md` or `AGENTS.md`):

> To draw a diagram, use `vcanvas page "<Folder>/<Canvas>" "<Page>" --from <skeleton.json>`. Then
> give the person the URL from `vcanvas link`. Add pages; never `write` over a page a person
> edited.

## On disk

```
~/varys-canvases/               $VCANVAS_ROOT
  .git/                         local history, no remote
  Projects/                     a folder (a plain directory; folders nest)
    release-plan/               a canvas: its directory name is fixed when it is made
      canvas.json               {"title", "pages": [{"id", "title", "file", "by", "updated"}]}
      week-1.excalidraw         one standard .excalidraw file per page
```

- Renaming a canvas or page changes only its title. Renaming a folder renames its directory.
- Writes are atomic (a temporary file, then a rename) and are made under a lock on the root.
- Delete commits the page first and then removes it with `git rm`, so
  `git -C ~/varys-canvases log` can always bring it back.
- Commit messages name the pages that changed and who changed them (a person or an agent).
- The list of recent pages is in `~/.local/state/varys-canvas/recent.json` (`$VCANVAS_STATE`).

## Settings

| Variable | Default | What it sets |
| --- | --- | --- |
| `VCANVAS_ROOT` | `~/varys-canvases` | where the boards are kept |
| `VCANVAS_STATE` | `~/.local/state/varys-canvas` | the recent pages list |
| `VCANVAS_CHROME` | `/usr/bin/google-chrome` | the Chrome used for headless jobs |
| `VCANVAS_COMMIT_IDLE_SECS` | `60` | the quiet time before a git commit |
| `VCANVAS_TAILNET_HOST`, `VCANVAS_OWNER_LOGIN` | from `tailscale status` | the tailnet name and owner |

## How it works

- `src/store.rs`: folders, canvases and pages. `src/git.rs`: history. `src/watch.rs`: the file
  watcher. A page that another process wrote becomes a `page-changed` event; the server ignores
  its own writes by their hash.
- `src/server.rs`: the JSON API, server-sent events, and the embedded web app (served at both `/`
  and `/canvas/`). Every write needs an `X-Vcanvas: 1` header, so another website can't post to
  it.
- `src/headless.rs`: the headless Chrome jobs. Chrome runs with a temporary profile and
  `--host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"`, so it can't reach any other host.
  The page runs Excalidraw's own `convertToExcalidrawElements`, `exportToSvg` or `exportToBlob`,
  and posts the result back.
- `src/cli.rs`: the commands. `web/`: the Vite + React front end, built into the binary with
  `rust-embed`.

## Development

```sh
make build        # npm ci + vite build, then cargo build --release
make test         # cargo test: storage, watcher, CLI (tests that need Chrome skip without it)
make e2e          # Playwright against a real server on a temporary root; screenshots in test/out/
```

Tests always use temporary directories. They never touch `~/varys-canvases` or a running service.

## About Varys

Varys is a personal orchestrator that runs a queue of AI agent sessions on one computer. Varys
Canvas is its whiteboard: agents sketch plans and flows, and the person who runs Varys (in the
code, "the operator") reviews and edits them. Nothing in Varys Canvas depends on Varys. The words
"operator" and "agent" in the code only record who last edited a page.

## Credits

- [Excalidraw](https://github.com/excalidraw/excalidraw) (MIT License, © Excalidraw) draws every
  board. Version 0.17.6 is bundled, with its fonts, which have their own licences.
- [tldraw](https://tldraw.dev) inspired the folders-and-pages layout. No tldraw code is used.

## License

[MIT](LICENSE) © 2026 Shoaib Ud Din
