# Browser — a Kehikot module

A real browser inside a Kehikot container: for the GitHub and GitLab issues and
pull requests the canvas is about, and for the app you are building (any
address; nothing here is Kehikot-specific).

- **Real Chromium, driven over CDP.** The module's server starts its own
  headless Chromium and drives it with `playwright-core`: your installed Google
  Chrome when there is one, else Playwright's Chromium, else it tells you how to
  install one. Chrome's DevTools protocol is on a pipe
  (`--remote-debugging-pipe`), never a port, so Chrome listens on nothing. Its screen streams into the container (`Page.startScreencast` on a
  canvas); your pointer, wheel and keys go back (`Input.dispatch*`); it is
  resized to the container (`Emulation.setDeviceMetricsOverride`). Host
  overlays stack over it as over any page.
- **Back, Forward, Reload and the address in the container's footer.** With a
  host that draws module footers (protocol 2.38.0, `drawsFooter`), they are a
  row along the bottom edge in the host's own look, with Save address; Reload
  is Stop while a page loads. A host that also draws a footer field (protocol
  2.46.0, `footerKinds` names `input`) has the address there too, and the page
  draws no row of its own. One that draws a footer but no field gets the page's
  title in the footer and the address alone along the top. A host that draws
  no footer gets the old bar along the top, unchanged (`src/lib/footer.ts`).
- **A loading screen while a page loads.** The protocol's cover, the same
  mark and sentence as Kehikot's own loading screen, over the whole browser:
  "Loading content…" with what is being opened, from the moment it is asked
  (a pick, a hand-over, a typed address) or, for a link clicked in the page,
  back or reload, once the load has taken longer than 300 ms. It ends on the
  page's first frame and its `domcontentloaded`. A load that failed says so
  with Try again; one still going after 30 s says it is taking long; either
  can be put away to look at the page as it is (`src/lib/loading.ts`).
- **Its own profile, kept.** Logins survive restarts, even one made a moment
  before Browser stopped (see "Stopping"). The profile is
  machine-level, in `~/Library/Application Support/Kehikot/browser-profile`
  (`$XDG_DATA_HOME/kehikot/browser-profile` elsewhere;
  `KEHIKOT_BROWSER_PROFILE` overrides it). It is never your own Chrome profile.
- **Agents drive it** through the module's MCP door: `navigate`,
  `current_url`, `back`, `forward`, `reload`, `read_page`, `find`, `click`,
  `type`, `key`, `scroll`, `screenshot`, `wait_for`, `cdp_endpoint`,
  `list_addresses`, `save_address`, `open_address`, and `highlight`, which
  outlines an element with a label before an agent touches it, so you see
  what is about to happen. Page content is untrusted data, and every tool that
  returns it says so.
- **A console you can read.** View › Show › Console lists what the page says,
  live: console messages with their `source:line`, uncaught exceptions, and
  requests that failed or answered 400 and up. Filter by level or by words;
  Clear empties it. It is text: nothing a page writes is drawn as markup.
  Agents read the same list with `console_log` and `network_failures`.
- **Chromium's own DevTools.** Run › Open DevTools (or the button in the
  Console) opens the real DevTools for the page you are looking at, in a
  window of its own. It is the frontend bundled in Chrome
  (`devtools://devtools/bundled/inspector.html`), speaking to that page through
  the module's DevTools proxy, in a Chrome app window with a throwaway profile,
  because that is where it reliably works: the desktop app draws modules with
  the system WebView, which cannot run DevTools, and the browser here is
  headless, so it has no window to dock it in.
- **Playwright attaches to the same browser.** The one way in is the module's
  own port: `ws://127.0.0.1:<module port>/cdp/<token>`, where the token is 32
  random bytes made afresh each time the browser starts. The address is the
  key: without it there is no socket and no `/json`; a page on another site, or
  a name that merely resolves to 127.0.0.1, is refused even with it. Several
  clients can attach at once, each with its own sessions. Run › Playwright
  endpoint… (or the `</>` button, or the `cdp_endpoint` tool) shows it with
  snippets:

  ```js
  const browser = await chromium.connectOverCDP('ws://127.0.0.1:8020/cdp/<token>')
  const page = browser.contexts()[0].pages().at(-1)
  ```

  ```
  npx @playwright/mcp@latest --cdp-endpoint ws://127.0.0.1:8020/cdp/<token>
  ```
- **Follows picks.** When the canvas selection names an issue or pull request,
  its page opens (the URL comes from the host's shared tracker reading,
  `tracker.get`). View › Follow picked issues, and the pinned button in the
  container header, stop and resume that.
- **Sharp text on Retina screens, when asked.** View › Sharp text on Retina
  screens, off unless turned on: a page that has stopped moving for half a
  second is shown again at the screen's own pixels. It costs Chrome's drawing
  more while scrolling afterwards, which is why it is a choice.
- **Keeps its view per space.** View › Show (the page, the Console, the
  Walkthroughs, Before and after), Follow picked issues and Sharp text are kept by the host
  for this module in the space (its instance, protocol 2.133.0), whatever
  kehikko shows it, and are back after a restart.
- **Opens addresses handed to the canvas.** Another module's `address.open`
  (protocol 2.16.0), or an agent's `open_address` at the host's door, puts a web
  address in `context.address`; Browser says `reacts: ['address']`, so the host
  knows it shows pages, and opens each address once (by its `at`, kept with
  `state.set`), says who handed it over, and offers "Save address".
- **Remembers the address per place.** A place is the space you stand in, filed
  under the protocol's instance key (`instanceKeyOf`, protocol 2.133.0), so a
  kehikko swap shows the same page. Addresses an older release kept per kehikko
  are found lazily: a space with none of its own opens the most recent one kept
  for it on any kehikko, and nothing is deleted. Each place keeps its own address; arriving
  restores it. A place where nothing was shown shows the empty space — never
  the page of the place before — offering the pages used in the spaces around
  it, the project's running dev servers (only the ports the project names in
  its scripts and config, asked on loopback) and its recent pages, with the
  address field.
- **Keeps pages ready.** Each place's page stays open in the background once
  you have seen it, so going back is instant and finds it as you left it,
  scrolled and typed into. A page out of sight is frozen (its scripts, timers,
  animations and media stop): it costs memory, not processor. Automatic keeps
  the 6 pages used most recently and often, within min(1 GB, 10% of memory);
  half of that when macOS says memory is short, only the page on screen when
  it is very short. Nothing is loaded speculatively.
- **Fresh without flashing.** A kept page shown again after a minute away is
  checked with the site (a conditional request with its ETag or
  Last-Modified); a changed one, or one whose site does not say after 15
  minutes away, is loaded again off screen and swapped in once painted. One at
  a time, never while the machine is busy, and never over something typed in
  the page: the footer then offers "Newer version available: Reload". "Never
  refresh this page by itself" is a toggle in the header.
- **Settings to tinker with**, each Automatic by default (the host's settings
  form): pages kept ready, their memory, when they refresh, how (ask the site
  first or always reload), and suggestions in an empty space.
- **Saved addresses**, per project, in the Go menu; Run › Save this address;
  Run › Edit saved addresses… to rename and remove.

## Skills

Four Claude Code skills, offered in Kehikot's Skills window like any module's.
Each is typed by you; an agent cannot start one.

- **`/browser-walkthrough <goal>`**: the agent does it in the Browser while you
  watch. Before each action it outlines the element and says in one line what
  and why; after each meaningful step it pauses for you to say "go on", and
  "I'll take it from here" stops it. It ends with a numbered step list with
  screenshots, kept in View › Show › Walkthroughs.
- **`/browser-before-after [ref]`**: for a UI change (the picked pull or merge
  request, or the one you name), the agent works out which screens the diff
  touches and asks you to confirm the list. It starts the app from `main` and
  from the change's branch in two scratch worktrees, on spare ports, captures
  each screen at the same sizes in light and dark, then stops both servers and
  removes the worktrees. The pairs show side by side in View › Show › Before
  and after. **Nothing is posted until you say so**: type
  `/browser-before-after post <ref>`, or press OK to post there. The pictures
  then go into the description through your own gh or glab, and Claude Code
  asks you before each command. On GitHub they are kept on a `kehikot-shots`
  branch of the repository, never on the change's own branch. Each picture's
  alt text starts with "Before" or "After", so a page that shows the change
  can pair them.
- **`/browser-repro <issue>`**: the agent reads the issue's steps and follows
  them in the Browser, outlined as it goes. Each step keeps what was done, what
  happened, a screenshot, and the console errors and failed requests since the
  step before. It tells you plainly whether the bug reproduced, then offers to
  post the evidence as a comment on the issue (only on your yes).
- **`/browser-open [what]`**: the picked issue, pull request or merge request
  (or a ref you name: `#12`, `!7`, `PR 41`, `owner/repo#5`) on its forge, read
  from the project's git remotes; or documentation: the project's own docs, or
  the official docs of the library the change or conversation is about, found
  from the project's dependencies and the version it pins. It says which page
  it chose and why, and saves it as a saved address when you ask.

Each skill is one `SKILL.md` in `plugin/skills/`, served at
`/kehikot/skills/<name>.md` with this module's real address filled in. A
session started for one process can be given all four with
`--plugin-dir <folder>` (`sessionPlugin()` in `skills.ts` writes that folder,
filled in, to the temporary directory), where they are listed as
`kehikot-browser:<name>` and typed as `/<name>`.

Only `http:`, `https:` and `about:blank` are opened. Nothing is sent anywhere:
frames go to this module's own page over its own fenced socket, and text to
whoever called the MCP door on this machine.

## Data

Once Kehikot keeps the project as a tree of spaces, the whole project's data is
in Root's folder, `<project>/.kehikot/modules/browser/`, and each space keeps the
page it last showed in its own folder, so a space you move keeps its page:

- `places.json` in each space's `modules/browser/` — the address last shown in
  that space (Root's beside the rest).
- `saved.json` — saved addresses.
- `settings.json` — Browser's settings, written only through the host's settings form.
- `walkthroughs/<id>/` — `walkthrough.json` and a screenshot per step (`01.png`, …).
- `repros/<id>/` — `repro.json`, a screenshot per step, and `comment.md`, the
  evidence as text for the issue.
- `shots/<ref>/` — `shots.json` and
  `<screen>--<width>x<height>--<theme>--<before|after>.png`; `post/` holds what
  is sent once you said OK.
- `moved.json` (Root's) — what moved in from the folder below.

`<project>/.kehikot/browser/` — all of the above in one folder, before the
project moved to the tree of spaces. The first time Browser opens such a project
it moves each space's page into that space's folder and the rest into Root's;
the old folder is kept, untouched, for you to remove.

## Development

```
./run.sh          # starts it; open http://127.0.0.1:8020/app
bun test
bun run typecheck
bun run build     # the page, built and stamped with the commit (a host does this)
```

`KEHIKOT_BROWSER_HEADLESS=0` shows the browser window, for debugging.

## Served ready-built

An installed copy is served from a page built ahead of time, by one Bun process
(`serve.ts`, the protocol's `run`), whenever `dist/` carries a stamp of the commit
checked out. Otherwise, as in a checkout somebody edits, `run.sh` runs Vite as
before, and says why when there is a stamp of another commit. `bun run build`
makes the build and the stamp; a host runs it when it installs or updates the
module, so a start never builds. A stale build is never served: `serve.ts`
answers the page and its files with a 503 that names both commits, while the
doors keep answering.

Both servers share the doors (`answer` and `ours` in `doors.ts`, mounted by
`doors()` on Vite and by `run` on Bun) and the stream (`streamSession` in
`browser/stream.ts`, on `ws` there and on Bun's WebSocket here). On Bun the
handshake fence is the protocol's `socketFence`, the same rule as `fenced`; the
ticket is still the first message. A frame waits for the last one to have left,
which is `ws.send`'s callback on Vite and Bun's `drain` here. A frame is the one
binary message on the socket (`src/lib/frame.ts`: its width and height, then
the JPEG's bytes), decoded on the page with `createImageBitmap`, off the main
thread; everything else is JSON text. While the host keeps the page hidden
(`kehikot.visible`, protocol 2.45.0), the page says `shown: false` and Chrome
stops casting until someone looks again.

**playwright-core works under Bun** (Bun 1.4.0, playwright-core 1.64.1, Chrome
155, macOS arm64), so nothing else changed. Checked against a local test page,
the built server and Vite (Node) side by side, each with its own scratch home,
registry and profile:

- `launchPersistentContext` (the `chrome` channel), CDP sessions,
  `connectOverCDP` from outside and the `cdp_endpoint` snippets;
- every MCP tool, in one scripted run per server (navigate, read_page, find,
  highlight, click, type, key, scroll, wait_for, screenshot, console_log,
  network_failures, back/forward/reload, show_view, the saved addresses,
  open_ref, walkthroughs, repros and before/after shots through to posting):
  the same answers on both, apart from times, ids and the port;
- the skills: each SKILL.md and its `!` line (`/api/skill/say`), and an OK to
  post typed through `/browser-before-after post <ref>`;
- the live view in a page, standalone and framed from another origin: frames
  drawn, the address bar, Back, pointer, keys and wheel through the canvas,
  console lines live; an animated page streams at 60 frames a second, about
  9 MB/s, on both;
- the fences: another origin, no origin and a rebound host name are refused
  with 403, and a wrong ticket closes with 4003;
- a download link is not downloaded (`acceptDownloads: false`) and DevTools
  opens its window, on both;
- a login kept in the profile survives a restart on both (see "Stopping").

Start, load and memory, Vite (0.3.0) against the built server, each started
fresh five times in a scratch environment. Memory is the module server only
(node and esbuild, or bun), not the Chromium it drives, which is the same
either way:

| | Vite dev | built (`serve.ts`) |
|---|---|---|
| spawn → first 200 | 272–428 ms | **169–192 ms** |
| page `load` | 276–345 ms, 45 requests | **38–53 ms, 3 requests** |
| page opened → first frame | 618–683 ms | **358–416 ms** |
| resident memory, started | 200–209 MB | **109–115 MB** |
| resident memory, page open and browsing | 308–311 MB | **116–122 MB** |

playwright-core itself is about 125 ms and 78 MB of that under Bun (Bun alone is
10 MB), which is why this module stays above the others that run ready-built.

## Stopping

A stop closes the browser rather than killing it. Chrome writes its cookies and
site data when it is asked to quit, so a login made a moment before a stop is
kept. `stopEngine` in `browser/index.ts` is that close: once, whoever asks, for
at most `STOP_WITHIN_MS` (2 s). After it, the DevTools window's throwaway profile
is removed, and nothing starts the browser again. The two servers both wait for it:

- the built server hands it to the protocol's `run` as `onStop`, which waits for
  it on SIGTERM and SIGINT (protocol 2.18.1, at most 2.5 s);
- on Vite, the stream plugin's `closeBundle` waits for it, and Vite's own SIGTERM
  handler waits for `server.close()`, which waits for `closeBundle`.

Both caps are inside the host's grace: it SIGKILLs a module 5 s after SIGTERM
on a normal stop, and 3 s after when the app quits. A close takes 33–69 ms.

Playwright's own signal handlers are off (`browser/signals.ts`). They race that
close and win, and the process then exits with Chrome half-way through writing:
with them on, a cookie set 100 ms before a stop was lost every time.

The DevTools window's profile is removed once Chrome has let go of it, which is
when its `SingletonLock` is gone. Chrome writes `Local State` while it quits, so a
folder removed sooner is written again. A removal that still finds files is
retried, and never throws. When either server starts serving, it sweeps the
`kehikot-browser-devtools-*` folders an earlier run left in the temporary folder.
It skips any folder a live Chrome holds, or made in the last minute: another copy
of Browser may have a window open.

Checked from the host's side: each server was spawned in its own process group,
sent SIGTERM to the group, and SIGKILLed after 3 s. Four cycles each, twice per
server. Every cycle set a cookie and localStorage, waited 100 ms, stopped,
restarted and read them back; one cycle per run had a DevTools window open.

| | Vite dev | built (`serve.ts`) |
|---|---|---|
| cookie and localStorage set 100 ms before the stop, back after a restart | 8 of 8 | 8 of 8 |
| SIGTERM → exit | 42–136 ms, code 0 | 39–118 ms, code 0 |
| DevTools profiles left after a stop | none | none |
| an hour-old leftover, at start | swept | swept |
