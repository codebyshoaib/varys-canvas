# Varys Canvas

Notes and whiteboards side by side in folders, on your own computer. Notes are plain Markdown files.
Boards are [Excalidraw](https://excalidraw.com) drawings, and AI agents can draw on them too.

One Rust binary, `vcanvas`, serves the app at **http://127.0.0.1:8776** and gives agents the open
folders from the command line. Notes are `.md` files and boards are `.excalidraw` files under
`~/varys-canvases/`, with their own local git history. The app itself sends nothing off the
computer: the editors and their fonts are built in, there is no CDN, remote or telemetry, and a
content policy makes the browser refuse any request to another address. What an agent reads through
`vcanvas` goes wherever that agent sends it; [private folders](#private-folders) are for that.

It was built as the notebook and whiteboard for [Varys](#about-varys), an agent orchestrator, but it runs on
its own.

![A note in Varys Canvas: a checklist, a live picture of a board, and a table](docs/screenshots/note.png)

## What you get

- **Notes.** Headings, checklists, tables, pictures, code and maths. Type `/` for the menu, or use
  the bar above the keyboard on a phone. Opening a note never changes its file, and an edit rewrites
  only the block you touched, so front matter, `[[links]]` and callouts stay as they were written.
  ⋯ › *Edit as plain Markdown* shows the raw text.
- **Boards in notes.** `/board` puts a new board in the text, and `![[Canvas/Page]]` shows one you
  have. Click it to draw on it right there; Esc or a click outside goes back to writing. *Full size*
  opens it over the note, and *Done* returns to the same line.
- **Goal notes, with Varys.** If you also run [Varys](#about-varys), each goal in The Climb gets a note of its own with
  the goal's steps inside, live: tick one here or there. See [Goal notes](#goal-notes-with-varys).
- **Tabs and a way back.** Open notes and boards stay in tabs. Back and Forward (Alt+←, Alt+→) and
  the path above the page go back to where you were.
- **Boards.** Canvases hold pages, the way tldraw groups them. *Sticky note* drops one on the board,
  ready to type in.
- **Folders** hold both, with drag to move, and a ⋯ menu (Rename, Move to…, Duplicate, Delete) on
  every row.
- **Search** over names, the text of notes and the text on boards. It reads the files each time;
  there is no index to go stale.
- **Private folders** that `vcanvas` commands leave out.
- **Autosave and history.** A change is saved to disk about a second after you make it. Changes
  are committed to a local git repository after a quiet minute. Whatever you delete stays in git.
- **Agents draw too.** `vcanvas page` adds a page from simple element skeletons (boxes, labels,
  arrows). An agent can't overwrite a page that a person edited unless it passes `--force`.
- **Safe when both edit at once.** A save based on an older version is refused. If a note or page
  changes on disk while you have unsaved edits, you choose: Keep mine, Take theirs, or Keep both.
- **Export** to PNG, SVG (fonts inlined, so no outside links) or `.excalidraw`.
- **Works on a phone** over Tailscale serve. The sidebar becomes a drawer.

| A board | A note on a phone |
| --- | --- |
| ![A board: the sidebar of folders, canvases and pages, and a sample task-flow diagram](docs/screenshots/board.png) | ![The same note on a narrow screen, in the dark theme](docs/screenshots/note-phone.png) |

| An agent changed the open page | The sidebar on a phone |
| --- | --- |
| ![The conflict prompt: Keep mine, Take theirs, or Keep both](docs/screenshots/conflict.png) | ![The sidebar as a drawer on a narrow screen](docs/screenshots/phone.png) |

## Private folders

Folders you make in the app start private. ⋯ › *Who can read this…* on a top-level folder changes
it; the folders inside follow.

- A private folder's files move to a second root, `~/varys-canvases-private`, with a git history of
  its own. The app shows both roots as one list.
- `vcanvas` commands leave private folders out of `ls`, `link`, `export` and error messages, and
  refuse to write there. Commands for agents have no option to look inside.
- **It is a rule, not a lock.** The files are not encrypted. A program that runs as you, an agent
  with a shell included, could still open them or call the local server directly.
- **It doesn't reach back.** Making a folder private stops the next read. What an agent already read
  has already been sent to its AI provider, and the open history keeps the older versions.

## Goal notes, with Varys

Think about a goal in its note, and see its steps in the same place. This needs Varys on the same computer; without
it, nothing here shows.

![A goal's note: its steps from Varys under the title, with days and a progress line, then room to write](docs/screenshots/goal.png)

- **Open note** on a goal in Varys's The Climb opens that goal's note. The first time, it makes one in the folder
  `Goals`, with an empty board in it. If `Goals` already has a note with the goal's name, that note is used and gets
  one line added.
- **The steps are Varys's.** The note shows them under its title, and a tick on either side shows on the other within
  about five seconds. No step is written into the note's file. When Varys isn't running, the note says so, and writing
  and drawing go on as usual.
- **The tie is one line** at the top of the file, `goal: "goals/12"`. Rename or move the note, or rename the goal, and
  it still holds. A copy of the note doesn't keep it, so a goal has one note.
- `Goals` is an open folder, so agents can read what you write there. ⋯ › *Who can read this…* makes it private; the
  button still opens it.
- **How they talk.** Varys writes its address and a key to `~/.config/varys/canvas-link.json`, readable by you only.
  Canvas's server reads it and calls Varys on `127.0.0.1`; the key never goes to the browser. It can read a goal, tick
  or reopen one of its steps, and undo that, nothing else. `VCANVAS_VARYS=off` turns all of this off.

## Install and set up your own

This repository is the program only. It comes with nobody's folders, notes or boards, and yours
never become part of it:

- **You start empty.** The first run makes an empty data folder, `~/varys-canvases`, and
  `~/varys-canvases-private` beside it for private folders. Make your first folder with the folder button above the list.
- **Your files stay on your machine**, in that data folder, as plain Markdown and `.excalidraw` files
  with a local git history that has no remote. Installing a new version or deleting your clone
  doesn't touch them. Back the two folders up as you would any others.
- **The data folder is always outside the clone.** Set `VCANVAS_ROOT` to keep it somewhere else;
  `vcanvas` refuses one inside its own source.

Requirements: Linux with `systemd --user`, Rust (stable, via [rustup](https://rustup.rs)),
Node.js 18 or later with npm (to build the front end), `git`, and Google Chrome (for agent
skeletons and exports; the app itself works without it).

```sh
git clone https://github.com/codebyshoaib/varys-canvas.git
cd varys-canvas
make install      # builds the web app and the binary, installs ~/.local/bin/vcanvas,
                  # and enables a systemd --user service on 127.0.0.1:8776
vcanvas seed      # optional: three folders and a made-up sample board (safe to run again)
```

Then open http://127.0.0.1:8776.

To build without installing, run `make build`. The binary is `target/release/vcanvas`. Run it
yourself with `vcanvas serve --port 8776`.

### The service

`make install` writes `~/.config/systemd/user/varys-canvas.service`:

```ini
[Unit]
Description=Varys Canvas (notes and boards on 127.0.0.1:8776)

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
vcanvas ls                                   # every open folder, canvas and note (names only)
vcanvas ls "Varys/Varys task flow"           # its pages, who edited each and when
vcanvas new "Projects/Release plan"          # a canvas (folders are made as needed)
vcanvas page "Projects/Release plan" "Week 1" --from skeleton.json   # add a page
vcanvas write "Projects/Release plan/Week 1" --from skeleton.json    # replace a page
vcanvas export "Projects/Release plan/Week 1" --png -o week1.png     # or --svg
vcanvas link "Projects/Release plan/Week 1"  # the URL to open it (notes too: "Home/Garden shed")
vcanvas serve --port 8776                    # run the app
vcanvas seed                                 # starting folders and the sample board
```

Paths are `Folder/…/Canvas/Page`. Titles match without regard to case, and so do their file
names. `vcanvas --help` and `vcanvas <command> --help` list every option. There is no command yet that reads
or writes the text of a note.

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
  you pass `--force`. Use `--force` only when that person asked for the change. If the page changes
  while the drawing is being made, `write` stops with exit code 2 and leaves it alone.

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
  Home/
    Garden shed.md              a note: its file name is its title
    Garden shed.assets/         the pictures in it
~/varys-canvases-private/       the private folders, laid out the same way, with their own .git
```

- Renaming a canvas or page changes only its title. Renaming a folder or a
  note renames it on disk, and a note's pictures go with it.
- Writes are atomic (a temporary file, then a rename) and are made under a lock on the root.
- Delete commits the page first and then removes it with `git rm`, so
  `git -C ~/varys-canvases log` can always bring it back.
- Commit messages name the pages that changed and who changed them (a person or an agent).
- The list of recent items is in `~/.local/state/varys-canvas/recent.json` (`$VCANVAS_STATE`); recent
  private items are listed inside the private root instead.

## Settings

| Variable | Default | What it sets |
| --- | --- | --- |
| `VCANVAS_ROOT` | `~/varys-canvases` | where open folders are kept; private ones go in the same path with `-private` added |
| `VCANVAS_STATE` | `~/.local/state/varys-canvas` | the recent items list |
| `VCANVAS_CHROME` | `/usr/bin/google-chrome` | the Chrome used for headless jobs |
| `VCANVAS_COMMIT_IDLE_SECS` | `60` | the quiet time before a git commit |
| `VCANVAS_VARYS` | `~/.config/varys/canvas-link.json` | where Varys leaves its address and key for [goal notes](#goal-notes-with-varys); `off` for none |
| `VCANVAS_TAILNET_HOST`, `VCANVAS_OWNER_LOGIN` | from `tailscale status` | the tailnet name and owner |

## How it works

- `src/store.rs`: folders, canvases, pages and notes. `src/space.rs`: the open and private roots, and
  the switch between them. `src/search.rs`: search. `src/git.rs`: history. `src/watch.rs`: the file
  watcher. A page that another process wrote becomes a `page-changed` event; the server ignores
  its own writes by their hash.
- `src/server.rs`: the JSON API, server-sent events, and the embedded web app (served at both `/`
  and `/canvas/`). Every write needs an `X-Vcanvas: 1` header, so another website can't post to
  it. Every save names the version it started from.
- `src/varys.rs`: goal notes, the only part that talks to Varys, and only on `127.0.0.1`.
  `web/src/note/GoalSteps.jsx` draws the steps.
- `src/headless.rs`: the headless Chrome jobs. Chrome runs with a temporary profile and
  `--host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"`, so it can't reach any other host.
  The page runs Excalidraw's own `convertToExcalidrawElements`, `exportToSvg` or `exportToBlob`,
  and posts the result back.
- `src/cli.rs`: the commands. `web/`: the Vite + React front end, built into the binary with
  `rust-embed`. `web/src/note/`: the note editor.

## Development

```sh
make build        # npm ci + vite build, then cargo build --release
make test         # make check, then cargo test (tests that need Chrome skip without it)
make notices      # rewrite THIRD_PARTY.md after a dependency changes
make e2e          # Playwright against a real server on a temporary root; screenshots in test/out/
```

Tests always use temporary directories. They never touch `~/varys-canvases` or a running service.

### Nobody's files in the repository

```sh
make check        # refuses notes, boards, pictures and data that aren't on the samples list
make hooks        # once in a clone you push from: checks every push the same way
git config --add vcanvas.private "my-company.com"   # words of your own that must never go out
```

Every file that isn't program code has to be named in `scripts/public-files.txt`, and the samples
there are all made up. The check also refuses home folders, tailnet names and email addresses, and
the push check reads every outgoing commit, not only the last. It can't see what a picture shows, so
look at a screenshot before you add it. `make hooks` changes no git settings: a global
`core.hooksPath` keeps working, and the check runs if that hook calls the repository's own.

## About Varys

[Varys](https://github.com/codebyshoaib/varys-app) is a personal orchestrator that runs a queue of AI agent sessions on one computer. Varys
Canvas is its notebook and whiteboard: agents sketch plans and flows, and the person who runs Varys (in the
code, "the operator") reviews and edits them. Varys Canvas works in full without Varys; with it, a goal can have [a note with its live steps](#goal-notes-with-varys). The words
"operator" and "agent" in the code only record who last edited a page.

If you run both, Varys's sidebar has a **Canvases** link that opens this app on its default port. Its README says
[how to connect the two](https://github.com/codebyshoaib/varys-app#varys-canvas).

## Credits

- [Excalidraw](https://github.com/excalidraw/excalidraw) (MIT License, © Excalidraw) draws every
  board. Version 0.17.6 is bundled, with its fonts, which have their own licences.
- [Milkdown](https://github.com/Milkdown/milkdown) (MIT License, © Mirone and contributors) is the
  note editor, with [CodeMirror](https://codemirror.net) for code and [KaTeX](https://katex.org) for
  maths.
- Every bundled package and font, with its licence: [THIRD_PARTY.md](THIRD_PARTY.md).
- [tldraw](https://tldraw.dev) inspired the folders-and-pages layout. No tldraw code is used.

## License

Varys Canvas is source available, free for noncommercial use, under the
[PolyForm Noncommercial License 1.0.0](LICENSE). You may not use it commercially.
© 2026 Shoaib Ud Din

The Varys Canvas name and logo are not part of that. If you publish a changed version, or publish this
one again, use another name and logo, keep the notices, say it is based on Varys Canvas with a link here,
and don't present it as your own original work. [NOTICE.md](NOTICE.md) has the details.

The bundled parts keep [their own licences](THIRD_PARTY.md). Versions published before 24 December 2026
stay under MIT for anyone who has them.
