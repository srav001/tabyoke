# Conformance gate

Run `pnpm conformance` with the dev dependencies and an installed Playwright
headless shell; `-- --driver cdp` runs the same gate over direct CDP (default: `playwright`). Set `BW_CHROMIUM_PATH` or pass `-- /absolute/path/to/chromium` to
select another installed executable. The gate does not download a browser.
Leave loopback ports 4311 and 4312 free before starting.

The gate checks the ordered plan: 45 Main, 1 Builder, 25 App Native and 3 Pure
outcomes. It replays all calls, including setup and verification evidence, and
checks actual command completion and counter progression. It writes
`tmp/p2-conformance-results.json` (`tmp/p3-conformance-cdp.json` for `cdp`) and exits nonzero on failure. The reference
harness Page Mode is not part of this gate.

## Reference harness captures

- **PushState:** run the same scenario again in a fresh Main session, starting
  with the reference harness `Visit('/nav')` and activation. Compare the six
  action replies and final read against `reference-pushstate.ts`, including
  tools, inputs, text, refs, URLs, and epochs. The isolated run is evidence for the existing outcome, not
  an additional outcome.
- **Non-HTML:** `reference-non-html.json` records the reference harness's native
  navigation and read replies for SVG, plain text, and JSON. The gate compares both replies exactly.
- **Historical measurements:** `reference-recorded.json` records character and image
  metrics, not exact reply parity.
