/**
 * Whether the tests that start a real Chromium run: `KEHIKOT_BROWSER_REAL=1` (the `real browser` workflow
 * sets it on GitHub's runners). Read here, imported by `setup.ts` BEFORE the protocol's preload, which drops
 * every `KEHIKOT_*` variable so no test reaches a running app — and so dropped this one too, and the
 * real-browser tests were skipped wherever they ran.
 */
export const REAL = process.env.KEHIKOT_BROWSER_REAL === '1'
