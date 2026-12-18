# Smoothness: findings and plan

All measured on GitHub's runners (ubuntu-latest, macos-latest, no GPU; the `smoothness` workflow, `bench/smooth.ts` and `bench/screencast-scale.ts`). The baseline is **Chrome itself, headless on the same runner, showing the same pages**. The Mac runner is noisy (first paint varied 1.4–3.9 s between runs), so budgets should be set on Linux.

## What was measured (with A1 and A2 in)

| | Browser (Linux 1× / 2×) | Chrome (Linux) | Browser (Mac 1× / 2×) | Chrome (Mac) |
|---|---|---|---|---|
| First paint, Enter → drawn | 101 / 69 ms | 44 / 24 ms | 3934 / 1403 ms | 516 ms |
| Click → paint, median | 15 / 19 ms | 7 / 6 ms | 34 / 42 ms (p95 427 / 180) | 8 / 16 ms |
| Key → paint, median | 14 / 19 ms | 10 / 12 ms | 30 / 32 ms (p95 281 / 115) | 7 / 15 ms |
| Wheel → paint, median | 23 / 34 ms | 32 ms | 89 / 76 ms | 60 / 71 ms |
| Page scrolling itself at 60 fps | **60 / 60 fps** | 60 fps | 28 / 26 fps | 27 / 16 fps |
| Scrolling with the wheel | **21 / 20 fps**, gaps up to 66 ms | 29 fps, gaps 33 ms | **11 / 11 fps**, gaps up to 277 ms | 22 / 16 fps |
| Processor while scrolling | 0.25 + 0.17–0.36 cores | 0.07 | 0.20–0.24 + 0.16–0.25 | 0.06–0.08 |
| Socket | 1.0 MB/s, ~50 KB a frame | — | 0.5 MB/s | — |
| Frame pixels at 2× (canvas 2000×1326) | **1000×663** | 2000×1326 | **1000×663** | 2000×1326 |
| Edge energy at 2× (sharpness) | 5.95 | 9.51 | 5.95 | 9.51 |

Memory is a sum of resident sizes and overcounts shared pages. It counts the dev server and a second browser for the module's page, so it is not a fair number yet.

## Where the time and the quality go

1. **Bug: every page was laid out at 1280×800, whatever size the container had.** `Stream.start` (app.tsx:318) overwrote the size the viewer had just reported, because React runs the child's effect first. A page in a 1000-px container was laid out at 1280 and shrunk: small, soft text and the wrong responsive layout, until the container was resized. **Fixed (A1)** (`src/wire/stream.ts`): the page now says 1000×663 and frames match the canvas.
2. **Bug: "Opening…" could stay over a page that had already loaded.** A new page's first frame can arrive before its state, and the cover ends only on a frame after the state, so a still page kept it up until the pointer moved (every run on Linux). **Fixed (A2)** (`browser/engine.ts`): after a state that names a new address, the newest frame is sent again when it came after the commit.
3. **Retina is half-resolution.** Chrome's screencast caps frames at CSS pixels, whatever the device pixel ratio, the maximum or the view-image scale (`bench/screencast-scale.ts`, both systems). A single `Page.captureScreenshot` does give device pixels, at 51 ms (Linux) to 169 ms (Mac) a picture.
4. **Wheel scrolling loses half its frames.** The pipeline itself carries 60 fps (the page scrolling itself is 60/60 on Linux), but wheel-driven scrolling gets 20–21 fps. Each wheel step makes its own trip and is dispatched in turn, so steps queue behind each other.
5. **First paint on Mac.** Enter is heard in 6–24 ms, the page loads at 0.8–2 s, then the first screencast frame takes another 0.5–1.8 s. On Linux the whole thing is about 100 ms.
6. **Processor: 6–9× Chrome's** for the same scroll: JPEG encoding in Chrome without a GPU, base64 over the pipe, then decoding and drawing in the module's page.

## Options

| | What | Cost | Expected |
|---|---|---|---|
| **A1** | The size fix (1 above) | Done, 1 line | Pages laid out at the container's size: crisp at 1×, right layout. Biggest quality win today. |
| **A2** | The cover fix (2 above) | Done, small | No "Opening…" left over a loaded page. |
| **A3** | Sharp when still: screencast while moving; ~120 ms after the last frame, one device-pixel screenshot (JPEG q90) drawn over it | Small–medium, engine and viewer | Retina at Chrome's sharpness whenever the page is still (edge energy 6 → ~9.5); costs one screenshot per pause. |
| **A4** | Wheel and pointer moves coalesced in the server while a dispatch is in flight; never waited on in turn | Small | Wheel scrolling from 20 toward the pipeline's 60 fps on Linux (target ≥ 45), gaps under 35 ms. |
| **A5** | First-frame fast path: no screencast frame within 50 ms of commit → take one screenshot; find what holds the load on Mac | Small + an investigation | Mac first paint bounded by the load (target < 1 s on the runner). |
| **A6** | Adaptive JPEG quality (lower while moving, high when still, with A3) | Small | Fewer bytes and less processor while scrolling. |
| **B** | Video instead of pictures (tab capture or WebRTC from the headless Chrome) | Large; headless tab capture is uncertain | 60 fps at lower bandwidth; text blurs while moving; still needs a device-pixel capture. Not recommended now. |
| **C** | A real browser view in the desktop app (a native webview, or an embedded Chromium) instead of a headless stream | Large: protocol and host. Native views break "the host's overlays stack over it". Desktop app only, not a plain browser. WKWebView has no CDP, so agents' Playwright would need an embedded Chromium (CEF, ~100+ MB) | **The only one that reaches "as smooth as Chrome"**, because it is a browser compositing on the GPU, with no round trip and no pictures. |

**"1000×" is not something to measure.** The honest target for A is: frames at device pixels when still, wheel scrolling at ≥ 45 fps with no gap over 35 ms (Linux runner), input to paint within 10 ms of Chrome, first paint within 2× of Chrome. Only C makes it as smooth as Chrome.

## Plan

A1 and A2 shipped together (0.11.21). Then A4, A3, A5 and A6, one pull request each, measured before and after by the
`smoothness` workflow, with Gherkin scenarios for what a person sees and `bench/budgets.json` tightened as each lands.
C is written up as a design for the person to decide on, and not built.

## Native page adapter

The native row comes from `bun bench/native.ts <report.json>` on CI. Chrome serves a single blank page behind
a loopback socket with the same path shape as Desktop. The timer starts after attachment and covers navigation,
agent reads from both sides, pointer, wheel, key and composition commands. The five-second ceiling is a timeout
for this whole exchange. A native viewer may start zero screencasts. The existing base comparison applies to both
limits. Desktop's packaged D2 fixture measures texture delivery and composition on Apple silicon separately.

The module uses one native page for one foreground viewer. The host owns the page's size and lifetime. A change
of space clears the page before opening that space's saved address. There is no warm page cache in this mode.
Multiple panes need multiple targets and use the streaming browser. A second viewer cannot join an active native
session. Hosts that decline, or a browser already running when the surface is offered, keep the regular stream.
