# Option C: the page drawn by the app itself — a design, not built

Browser today runs a headless Chrome, takes pictures of the page (`Page.startScreencast`), sends them
over a socket and draws them in the module's iframe; the person's pointer and keys go back the same way
(`bench/smoothness.md`). A1–A6 make that pipeline as good as it can be. This note is about the one thing
they cannot do: be the browser itself. It says what it would take, what it would cost, what breaks, and
what it would change in the protocol and the host. Nothing here is built; whether to build it is the
person's decision.

## What A cannot reach, and C would

Measured on CI (Linux runner, `smoothness.yml`), after A1–A4:

| | Browser (A1–A4) | Chrome itself | C, expected |
|---|---|---|---|
| Click / key to paint, median | 15–17 ms | 7–9 ms | Chrome's: 7–9 ms |
| Wheel scrolling | 54 fps | 50–53 fps | Chrome's, and 120 Hz on a ProMotion screen |
| Processor while scrolling at 60 Hz | 1.0–1.5 cores | 0.1 cores | about Chrome's |
| Picture | cast at CSS pixels; sharp once still (A3) | device pixels always | device pixels always |
| First paint, Mac runner | 1–2.5 s | ~0.5 s | Chrome's |

The floor under A is structural. Every frame is painted, read back, JPEG-encoded, sent, decoded and
drawn again, and every input crosses two processes before Chrome sees it. The screencast is capped at CSS
pixels, so a moving page on a Retina screen is always half resolution. And the work is done twice: once
by the headless Chrome, once by the page showing it.

## The shapes C can take

**C1. A WebKit view from the shell (Tauri 2 child webview).** The desktop app is Tauri 2, and its window
is a WKWebView (wry). Tauri 2 can add a second, native webview to the same window (`Window::add_child`,
behind the `unstable` feature) and place it at any rectangle.
- Costs nothing to ship: it is the system's WebKit.
- It is Safari, not Chrome. There is no DevTools protocol, so every agent tool Browser has (`read_page`,
  `click`, `find`, console and network buffers, highlights, screenshots, repro and walkthrough
  recordings, the DevTools window) would have to be written again over `WKWebView` and Web Inspector
  APIs, and several have no WebKit equivalent (network failures as Chrome reports them, the CDP proxy
  other tools attach to).
- A page that only works in Chrome works differently from the one agents test against.

**C2. Chromium embedded in the shell (CEF as a native child view).** The shell links the Chromium
Embedded Framework and places a CEF browser view over the container's rectangle. CEF speaks the DevTools
protocol on a port, so the module's engine attaches to it instead of starting its own headless Chrome,
and every agent tool keeps working.
- It is Chrome: same engine, same protocol, same pictures agents take.
- About 200 MB more app to download, a Rust/C++ build with CEF's binary distribution, its own code
  signing and notarisation, and the shell owns Chromium's security updates — a CEF release follows every
  Chrome release, roughly monthly, and an app that shows web pages and lags behind them is a hole.

**C3. Chromium's own pictures, shared as a texture.** CEF's off-screen rendering with shared textures
(IOSurface on macOS): Chromium paints into a GPU surface the shell composites under a transparent hole in
its webview. No JPEG, no socket, no second decode; overlays stay HTML on top.
- Keeps HTML overlays working (the main breakage of C1 and C2, below).
- The hardest to build: transparent regions in a WKWebView, compositing a foreign IOSurface under it,
  and input forwarded from the shell to CEF by hand. Few apps do it; debugging it is native-only.

C2 is the one that reaches the numbers in the table with the least rewriting of Browser. C3 is C2 with
the overlay problem solved, at several times the cost. C1 is cheap only until the agent tools are counted.

## What breaks

- **Anything drawn over the page.** A native view is above every HTML element of the window, whatever
  its z-index. The host draws over containers: header menus and tooltips, the Inbox panel, drag and
  resize ghosts, folded and unfolded containers sliding, dialogs, the jump banner. Each of those would
  either hide the native view while it is open (the page blinks away) or need the host to know every
  overlay's rectangle and clip the view around it. Browser's own UI over its page — the "Opening…" cover,
  highlights, the find bar, panes' tabs — has the same problem from the inside. (C3 does not have it.)
- **Position.** The page is wherever the module's iframe is, which is wherever the host's arithmetic put
  it (`src/host/rects.ts` in the host): the canvas scrolls, containers move and resize, kehikot switch,
  frames stay alive hidden. Today the iframe moves with the DOM for free. A native view has to be told
  every rectangle and every show/hide through the shell, in the same frame, or it lags and floats over
  the wrong place while the canvas scrolls.
- **The web host.** The development page (4181) and any host in an ordinary browser have no shell and
  no native views. Browser has to keep today's pipeline as the fallback, so both paths are maintained.
- **Focus and keys.** Keys typed in a native view never reach the host's page. The host's chords
  (`Alt+Shift+N`, the reload keys, Escape for menus) would have to be caught by the shell and handed to
  the host; focus moving between the HTML and the native view has to be handed over by hand too.
- **Panes.** Browser's split panes are several pages at once: several native views, each placed and
  clipped.
- **Tests.** Behaviour scenarios run the module in a browser on CI. A native view needs the desktop app
  on a macOS runner with a screen: slower and flakier tests, and none on Linux.

## What the protocol and the host would need

1. **A surface a module may ask for** — a new capability in the protocol, declared in the manifest
   (`declares.uses: ['surface']`) and held to it like every method (`hold` in the host's grants):
   - the module's page asks `kehikot.surface.open { id, rect }` for a rectangle inside its own iframe;
   - the host answers with a surface id, or `declined` when no shell can give one (web host, older
     app), and the module falls back to its pictures;
   - `kehikot.surface.move { id, rect }` on resize; `kehikot.surface.close { id }`.
2. **The host as the surface's keeper.** It already knows each iframe's rectangle and visibility. It
   would add the surface's rectangle to them, follow scrolling, folding, moving and kehikko switches,
   and tell the shell `place / hide / show` through the desktop bridge — and hide the surface whenever
   it opens an overlay that crosses it (a rule next to `src/host/header.ts` and the Inbox).
3. **The shell.** A child view per surface (CEF for C2), placed by the host's messages, and a DevTools
   port per surface handed to the module's server (so its engine attaches instead of launching), keys
   the host claims forwarded back to the host's page, and CEF's updates shipped with the app.
4. **Browser.** The engine attaches to the shell's Chromium when it is given a port, and keeps its
   headless Chrome otherwise; the viewer asks for a surface and draws pictures only when declined.

## Cost, roughly

| | C1 WebKit | C2 CEF view | C3 CEF texture |
|---|---|---|---|
| Shell | 1 week | 3–5 weeks, plus CEF build, signing, updates for good | 6–10 weeks |
| Protocol + host (surfaces, overlays, focus) | 2 weeks | 2 weeks | 1 week (no overlay hiding) |
| Browser | 4+ weeks (every agent tool over WebKit) | 1 week (attach to a port; fallback stays) | 1–2 weeks |
| App size | +0 | +~200 MB | +~200 MB |
| Ongoing | WebKit differences | a CEF release a month | a CEF release a month, and native compositing |

## Recommendation, for the person to decide

Finish A (A5 first paint, A6 picture quality) and see where it leaves the numbers. If being as smooth as
Chrome still matters after that, C2 is the shape to try, and the cheapest proof is a spike in the shell
alone: one CEF view over a fixed rectangle, scrolled and clicked, measured against Chrome, before any
protocol work. The overlay problem should be decided before that spike, because it decides between C2
and C3.
