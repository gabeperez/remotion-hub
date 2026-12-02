# re.motion

> **New here or non-technical?** See the [Easy Install Guide](INSTALL.md) (includes a 1-click copy & paste prompt for Claude, Claude Code, Gemini, Antigravity/AGY, ChatGPT, and Codex).

A local launcher for Remotion Studio. Type `re.motion` in the browser to get a
picker of every Remotion project; click one and its Studio starts (or is
reused) and opens.

- **Auto-discovery.** Any folder inside a watched folder whose `package.json`
  depends on `remotion` shows up. The installer asks where your projects live (or
  searches your home folder) and saves those folders as `roots` in
  `projects.json`; `~/code`, where **+ New** creates projects, is always watched.
- **Names and settings** live in `projects.json`: display name, description,
  Studio port, default composition, thumbnail frame, accent color, `hidden`.
- **Deep links:** `re.motion/<project>` or `re.motion/<project>/<composition>`
  starts that Studio and jumps straight in.
- **Thumbnails** are real frames rendered with `remotion still`, re-rendered
  when the project's `src/` or `public/` changes.
- **Studios run detached** and survive hub restarts. The hub re-adopts a running
  Studio by asking Remotion to start it again, which answers "already running".
- **Keyboard:** `/` to search, arrows to choose, Enter to open.
- **History and offline projects.** Every project stays listed whether or not its
  Studio is running: **Live** ones open instantly, **Offline** ones get a
  **Boot Studio** button (with the startup log shown while it boots). Projects
  you've opened are remembered even outside the watched folders; if a folder is moved or
  deleted it moves to **History · missing folders** with "Remove from history".
  Each card shows which compositions you opened last, and when.
- **Agent sessions.** Each card lists the Claude Code (and Codex) conversations
  that worked on that folder, found by scanning `~/.claude/projects` and
  `~/.codex/sessions` for references to the project path, parsed once and
  cached. Each shows its title, your last prompt, the exact resume command
  (`cd <launch dir> && claude --resume <id>`), **Resume in Terminal**, **Copy
  command**, and **Open on web** for sessions linked to claude.ai.
  **New Claude session here** starts a fresh one in the project folder.
  Terminal is opened via a `.command` file, which needs no Automation
  permission. (cmux can't be driven from outside: its socket is in password
  mode with no password saved.)
- **Self-healing.** The hub runs under launchd with KeepAlive; if it crashes or
  is killed it's back within seconds.

## Pieces

| Piece | Where |
|---|---|
| Hub server (Bun) | `server.ts` on `127.0.0.1:4480` |
| Page | `index.html` |
| Login service | `~/Library/LaunchAgents/com.remotion-hub.plist` (written by `scripts/install.sh`) |
| Domain | `/etc/hosts` → `127.0.0.1 re.motion`; Caddy on :80 proxies `http://re.motion` → :4480 |
| Runtime data | `.data/`: state, Studio logs, thumbnails, `hub.log` |

## Setup (once)

```bash
curl -fsSL https://gimme.coffee/remotion/install.sh | bash   # or: bash scripts/install.sh from a clone
brew install caddy && brew services start caddy
sudo bash scripts/setup-domain.sh      # optional: hosts entry + Caddy site for http://re.motion
```

Config lives in `projects.json` (yours, not in git; see `projects.example.json`):
`roots` (folders whose child folders are scanned), `extraPaths` (single project
folders), `newProjectDir` (where **+ New** creates projects, default `~/code`),
and per-project `projects` settings.

The first time, type `re.motion/` with the slash (or `http://re.motion`).
Browsers treat an unknown ending like `.motion` as a search until they've
visited it once. After that, plain `re.motion` autocompletes.

## Operate

```bash
launchctl kickstart -k gui/$(id -u)/com.remotion-hub        # restart hub
tail -f .data/hub.log                                        # hub log
tail -f .data/logs/<project>.log                             # a Studio's log
```

## Chat inside Studio (Studio bridge)

`bridge.ts` + `bridge-client.js` put a **Claude** button in the corner of any
Studio that opts in. Each chat message runs `claude -p` in the project folder,
resuming one conversation per project, with the open composition, playhead and
selection attached. Claude also gets the Studio's own tools (timeline sequences,
selection, outlines, seek, play) plus `render_frame`, so it can look at a frame.

**Every project gets this automatically** (`editor/setup.ts`). When the hub
opens a Studio it installs `src/studio-bridge.ts`, calls `connectStudioBridge()`
from the entry file (as a function: a bare side-effect import gets tree-shaken
when `package.json` has `"sideEffects": ["*.css"]`), adds a `.mcp.json` entry so
terminal Claude Code sessions get the live Studio tools too, and restarts a
Studio that was already running. On the first Insert into a composition it
wires `<Overlays />` into that composition's component and installs any
`@remotion/*` package the clip needs, at the project's own Remotion version.

**Minimize.** The panel's **—** button, `Esc` inside the panel, or `⌥C` anywhere in
Studio (except while typing in Studio's own fields) tucks it into a small corner
pill. The chat keeps running: the pill says "working…" while Claude runs and
"new reply" when it finishes. The open/minimized state is remembered.

**Move, resize, dock.** Drag the panel by its header, resize it from the
bottom-right corner, double-click the header to snap it back to the corner.
**⇥** docks it as a full-height sidebar: Studio re-lays itself out beside it,
so it covers nothing (drag the sidebar's left edge to change its width). The
layout is remembered.

**Proof: spelling and grammar (American English).** The panel's **Proof** tab
checks the words viewers read: JSX text, prose-like props and data strings, and
string values in JSON under `src/`. It skips code-like strings (ids, paths,
colors, CSS, font stacks, layer names, function arguments such as schema
descriptions) and Japanese. Checking is done by a local **LanguageTool**
(`brew install languagetool`, port 8781, nothing leaves the Mac), started on
demand and stopped after 15 idle minutes, plus a few homophone rules it misses
("their going", "your welcome", "there friends", "loose nothing"). Each issue
has one-click suggestions (a normal checkpoint, so ↶ undoes it), Ignore, Add to
dictionary (`dictionary.txt`, shared by all projects; "Add N names" does
product and people names in one go), and a file:line link that opens Cursor.
The tab shows the live count, it re-checks after every change, and Studio's
text fields get American-English spell-check underlines while you type. The
launcher's Render menu shows the count before you render.

**Timeline side-scroll and scrub.** Over the timeline, a sideways swipe or
⇧+wheel scrolls sideways when zoomed in; when the whole video fits, it scrubs
the playhead instead (the distance you swipe is about the distance the playhead
moves). Any wheel over the time ruler does the same. ⌥+wheel/swipe steps frame
by frame, over the timeline or the preview. ⌘/Ctrl+wheel and pinch still zoom.
A small label shows the frame and time while scrubbing.

**Undo anything the panel changed (`snapshots.ts`).** Every chat turn and every
Insert/Animate/Clip edit is checkpointed in a private shadow git repo per project
(`.data/snapshots/<id>.git`), so it works in projects with no git of their own
and never touches their history. Media and build output are excluded. **↶ / ↷**
in the header undo and redo the latest change, each reply shows "N files changed ·
Undo this", and the clock icon lists the history. Undo reverses only that
change's diff, so later edits made elsewhere survive; if a later edit touched
the same lines it refuses instead of guessing. **Restore** puts the whole project
back to before a checkpoint, and is itself undoable.

Security: the socket only accepts pages from localhost/127.0.0.1 origins that map to a
known project port, and `/mcp/:id` rejects any request with a non-local `Origin`.
Chats run with `--permission-mode bypassPermissions`, the same as Gabe's global setting.

## Editing text on the canvas

Double-click any word in the preview and type right there, in the video's own
font, size, color and layout (the word you clicked is selected). The whole
block the word belongs to (line or paragraph) becomes editable: Studio's
renderer owns the preview DOM, so an exact copy of the block is laid over the
original and made editable, and the original reappears with your change once it
hot-reloads. Enter saves, Shift+Enter adds a line, Esc cancels, and clicking
elsewhere keeps what you typed.

Prefer a separate editor? **Edit in a box** on the hint bar (or Insert tab →
"Double-click text to edit it: In a box") opens a large text box instead, and
that choice is remembered.

Saving (`editor/blocktext.ts`, `editAnyText` in `editor/ops.ts`) works however
the text is built:
- **One element per word** (`<Rise at={0}>Your</Rise> <Rise at={3}>iPhone</Rise>…`):
  changed words stay in their element, an added word gets a copy of its
  neighbor's element, a removed word takes its element with it, and line breaks
  (`<br />`) move where you put them. Word timings that step evenly (at 0, 3, 6…)
  are renumbered to keep the rhythm.
- **One string** (a prop like `"Trusted\nfriend."`, data): replaced, keeping line breaks.
- **One string per line** (`<Slide title="…" accent="…" />`): each changed line is
  matched to its own string.
Only files the open composition renders are searched, so look-alike text in
variants for other compositions is left alone. If the same words still appear
in more than one place, the editor lists them and you pick one. Nothing is
guessed. Every save is a checkpoint (↶ undoes).

## Editor tabs: Insert / Animate / Clip (CapCut-style)

The Studio panel also edits the project directly, without a model call
(`editor/ops.ts`, `editor/keyframes.ts`, `editor/source.ts`: TypeScript AST
edits, re-formatted with the project's Prettier):

- **Insert**: text, emoji stickers, shapes, and media from `public/`. Upload a
  file or drop one anywhere on Studio (saved to `public/media/`, duration from
  ffprobe). Everything lands at the playhead on the composition's overlay track,
  `src/editor/tracks/<CompositionId>.tsx`, as literal named layers, so Studio
  can move, trim, split (⌘⇧D), ⌘D and Delete them. Keyframes follow a clip
  when it's dragged in time; Studio shifts them.
- **Animate**: In / Out / Loop presets on the selected layer, merged into its
  existing keyframes (a loop starts after an entrance settles). Anchor to the
  clip edges or the playhead. Plain-text layers get a text field.
- **Clip**: speed, volume, fade in/out, mute on video/audio clips, plus
  **Auto-captions**: Studio's in-browser Whisper transcribes the clip to
  `<name>-captions.json`, and a word-by-word `CaptionTrack` clip is added, aligned
  to the source clip. The first run installs `@remotion/whisper-webgpu` and
  restarts Studio; the job is saved in localStorage and resumes itself.

Project setup (once): render `<Overlays />` from `src/editor/Overlays.tsx` on top
of the scenes. The hub scaffolds `Overlays.tsx`, `Captions.tsx` and `tracks/` on
first insert. Name that folder anything but `overlays/`: macOS is
case-insensitive, and it would collide with `Overlays.tsx`.

**Scene timing (`watch` in projects.json).** A project can list files plus a
command to run when they change. ph-vercel-day-hype runs
`bun scripts/sync-timeline.ts` on every save of `src/VercelDayVideo.tsx`. Its
scenes are literal `<TransitionSeries.Sequence>` lengths, so trimming one in
Studio ripples the rest. The script snaps lengths to the beat, rewrites
`src/timeline.json` and regenerates the music, and the panel shows a notice.

## Studios on re.motion

On `http://re.motion`, Studios open at **`re.motion/<CompositionId>`** (case-insensitive,
so `re.motion/pickstrailer` works) instead of `localhost:<port>/<CompositionId>`.
The hub reverse-proxies to the right Studio. A page is matched by composition (the
hub re-indexes compositions when it sees an unknown one). The page's own requests
(`/bundle.js`, `/api/…`, `/events`) are routed by their Referer, so Studios from
different projects can be open side by side. Anything ambiguous goes to the last
Studio opened on this host (`rm_studio` cookie). `re.motion/<project>[/<comp>]` and
the launcher's Open button land on the same URLs. The panel talks to the hub
same-origin there (`/bridge/ws?page=…`).

## Remotion versions, packages and skills

- **Creative kit:** when the hub opens a Studio it tops up a curated set of `@remotion/*`
  packages in the background, at the project's own Remotion version (`CREATIVE_KIT` in
  `editor/setup.ts`, with the reasons for what's left out).
- **Upgrade everything:** `sh scripts/upgrade-all.sh` runs `npx remotion upgrade` in every
  project, then tops up the kit at the new version.
- **Skills:** the Remotion Agent Skills are installed globally in `~/.agents/skills`
  (`npx skills add remotion-dev/skills -g -a codex -s '*' --copy`), which is where Studio
  looks. Claude Code gets the same skills from the Remotion plugin, so they're
  deliberately not copied into `~/.claude/skills` (that would load them twice).
- Remotion 4.0.529+ rejects Studio API POSTs without an `Origin` header; the re.motion
  proxy rewrites it to the Studio's own origin.

## Render from the launcher (`renders.ts`)

Each card has **Render**: pick a composition, then **Video** (the project's own
render settings and output name), **Video + share copy** (plus a small
fast-start `-share.mp4` for posting) or **Poster frame** (a PNG at the thumbnail
frame, in `out/`). No Studio needed. Jobs run one at a time with live progress on
the card, then **Open** / **Show in Finder** and a macOS notification. The queue
is kept in `.data/renders.json`.

## Idle Studios stop themselves

Every 5 minutes the hub stops a Studio that has had no tab open for
`idleStopMinutes` (top level of `projects.json`, default 120, `0` = never), or
whose tabs have gone untouched for 4× that. Never while its chat or a launcher
render is running, or while Studio itself is rendering. The card then says
"auto-stopped (idle)", and any page load on re.motion or **Boot Studio** starts
it again in about a second.

## Choosing where renders are saved

The panel adds a **Choose folder…** button next to the render dialog's Output name.
It opens the macOS folder picker (via the hub's `pickFolder` op, `osascript choose
folder`), starting in the current output folder, and keeps the file name. Folders
inside the project are written relative (`out/…`), others as absolute paths.
Studio resolves `outName` with `path.resolve(projectRoot, outName)`, so absolute
paths render in place. Paths with a hidden folder or `? * + % :` are rejected up
front, because Studio wouldn't accept them.

## On your phone (Tailscale)

re.motion also answers at this Mac's Tailscale name, so any of your devices on
the tailnet can use the launcher, Studios and the panel. It's private to your
tailnet, nothing is public on the internet.

1. On this Mac, sign in to Tailscale (menu bar icon → Log in).
2. `sh scripts/setup-tailscale.sh`. It shares the hub over HTTPS with
   `tailscale serve` (plain HTTP inside the tailnet if HTTPS isn't enabled) and
   prints the address, like **`https://<your-mac>.<tailnet>.ts.net:8443/`**. Port 8443 leaves
   the plain https address free for anything else you serve.
3. On the phone, install Tailscale, sign in with the same account, open that
   address and Add to Home Screen.

**Type `re.motion` on the phone too.** `dns.ts` in the hub is a tiny DNS
server (port 53) that answers only the names in projects.json `tailnetNames`
(default `re.motion`) with this Mac's Tailscale addresses and refuses everything
else. Point Tailscale split DNS at it once: admin console → **DNS** →
**Add nameserver → Custom** → this Mac's Tailscale IP (`100.x.y.z`, in the Tailscale menu) → turn on **Restrict to domain** →
`re.motion` → Save. Then, on any device with Tailscale on, `http://re.motion`
reaches this Mac, where Tailscale Serve's `:80` (a raw TCP forward: its web mode 404s names it doesn't own) hands it to the hub. Type
`http://re.motion` the first time (Safari treats a bare `re.motion` as a
search). This Mac's short tailnet name (`http://<your-mac>`) works too, with no setup.
The DNS server is off by default: set `ENABLE_TAILNET_DNS=true` in the login service's environment to turn it on.

How it works: the hub reads the Mac's tailnet name from the Tailscale app (with
`TERM` set, or the app binary tries to open its GUI instead of acting as a CLI) and
treats it like `re.motion` (Studios at `/<Composition>`, the panel same-origin).
Only that exact name and loopback may use the bridge. Projects load the panel
script from the page's own origin (`src/studio-bridge.ts`; older copies are
upgraded in place). The Mac has to be awake to answer: `caffeinate -s` (or
System Settings → Battery → Prevent automatic sleeping when the display is off)
keeps it up while plugged in. With the lid closed and no external display, macOS
sleeps anyway.

## On a phone

**Launcher.** Below 640 px wide it becomes a CapCut-style home: two-column
project tiles with the thumbnail first, a LIVE badge and render progress on the
tile, tap to open. The **•••** on a tile opens a bottom sheet with Open/Boot
Studio, each composition, Render (with the spelling check), agent sessions
(open on web, copy the resume command) and More. Mac-only actions (Cursor,
Finder, Terminal) are hidden on touch screens. It's installable: Share → Add to
Home Screen opens it full screen with its own icon (`manifest.webmanifest`,
`apple-touch-icon.png`).

**Studio.** Below 760 px wide the panel script switches to a mobile mode:
- A bottom toolbar: **Chat · Text · Insert · Animate · Clip · Proof** (chat
  shows a dot while Claude works or has replied; Proof shows the issue count).
- Each tool opens as a bottom sheet that rests on the toolbar (or on the
  keyboard while typing), short enough to keep the video in view. Drag the
  handle up for more, down to close.
- **Text** lists every piece of text on screen at the playhead; tap one to edit
  it in the sheet (same saving rules as on the canvas). Double-tap text on the
  video to edit it in place.
- Studio's own layout gets 60 % preview / 40 % timeline, and the timeline's
  layer names are capped at a third of the width so the tracks are usable.
