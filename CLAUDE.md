# Browser — notes for agents

## Storage and the tree of spaces

Project data only under the project's `.kehikot/`, built with the protocol's
helpers (`store.ts`, `records.ts`). Once the host has moved a project to the tree
(`projectOnTree`), each space's `places.json` is in its own `modules/browser/`,
keyed without the space (`keyInSpace`/`keyOfSpace` in `src/lib/places.ts`), and
everything that is the whole project's is Root's (`homeOf`). Every place of the
project is the host's `spaces.tree` walked by the protocol's subtree core
(`rooted`, `flatten`), never the folders, the same at every depth. The flat
`.kehikot/browser/` moves in once, in `resolveProject` (`tree.ts`,
`copyIntoTree`), switched by `moved.json`, the old folder kept.

## Testing behaviour

A new behaviour is tested by a Gherkin scenario, not a unit test: `behaviour/features/<subject>.feature`, in the
person's words, with each step's code in `behaviour/steps/` (listed in `steps/index.ts`). `bun run behaviour`
(`behaviour/gherkin.ts`) runs every scenario end to end against the real module: its own server and Chrome on a
scratch profile and launch secret (`behaviour/harness/module.ts`), a loopback site that counts its loads, and the
module's page in a headless browser. A sentence no step matches fails. The `real browser` workflow runs them.
`BEHAVIOUR_DEBUG=1` prints what the page and its server say to each other. Add no new `*.test.ts(x)`.

## Smoothness

`bench/smooth.ts` measures Browser against Chrome showing the same pages: first paint, input to paint, frames while
scrolling, processor, socket bytes, sharpness at 1× and 2×. It runs on CI only (`smoothness` workflow), never on a
person's machine, and on a pull request it measures the base too. `bench/budgets.ts` enforces `bench/budgets.json` on the Linux runner. A
budget may only tighten: lower a `most`, raise a `least`, never the other way. The findings and the plan are in
`bench/smoothness.md`. `KEHIKOT_BROWSER_TRACE=1` makes the engine log when each step of showing a page happened.

## Releasing

Kehikot installs and updates this module from its GitHub releases, not from `main`.
Nobody tags by hand: merging the version bump is the release.

1. Bump `version` in `package.json` (semver). It is the only place the version
   is written: the manifest reads it.
2. Write `notes/<version>.md`: what a person notices (see `notes/README.md`).
3. Open a PR with both; merge it.
4. On that push to `main`, `.github/workflows/release.yml` (the shared
   `module-release.yml` in Jalez/kehikko-desktop) sees that `package.json`'s
   version is newer than the latest `v*` tag and that the notes exist, creates
   the annotated tag `v<version>` on the merge commit, checks the notes,
   typechecks and tests, then publishes the release "Browser <version>" in the
   same run. A push that keeps the version releases nothing; a newer version
   without notes fails the run. If a check fails nothing is published: fix it
   in a PR with a newer version.

## Ready-built

`run.sh` serves the built page (`serve.ts`, the protocol's `run`) when
`dist/.kehikot-built` names the commit checked out, and Vite otherwise. `bun run
build` makes it; a host runs that at install and update, never at start. Under Bun
playwright-core works as under Node; the stream socket is Bun's own WebSocket.
Anything about what the module says lives in `doors.ts` and `browser/stream.ts`
(`streamSession`), shared by both servers; `serve.ts` and `vite.config.ts` only
mount them.

## Stopping

A stop closes Chrome (`stopEngine`, `browser/index.ts`) and both servers wait for
it, within 2 s: `run`'s `onStop` and Vite's `closeBundle`. Keep any stop inside the
host's 3 s quit grace. Keep Playwright's signal handlers off (`browser/signals.ts`)
for every browser this module launches, or a stop kills Chrome mid-write again.
