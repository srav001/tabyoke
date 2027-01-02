# Benchmarks

A conformance suite checks both drivers. Two kinds of comparison measure this package against the reference harness
it follows: live runs with a real model, and simulations where model turns are replayed or scripted.

## Conformance suite

Checks that both drivers give the recorded results on local fixture pages.

```sh
pnpm conformance                    # Playwright driver
pnpm conformance -- --driver cdp    # direct CDP driver
```

`pnpm conformance` builds the injected sources, type-checks, then runs `node tests/conformance/run.mjs`. It needs
the dev dependencies, an installed Playwright headless shell (or `BW_CHROMIUM_PATH`)
and free loopback ports 4311 and 4312. It prints `N/M <driver> conformance outcomes passed` and exits non-zero on any
failure.

## Live model

The same agent app ran the same tasks twice: once with the reference harness and once with this package in its place,
through `tabyoke/effect`. The model was `meta/muse-ember-1.1` with low reasoning, over OpenRouter, in Docker limited to
1 vCPU and 2 GB. There were 4 multi-step flows on public demo sites (a shop checkout, an HR app, and a set of classic UI
test pages), run for 3 alternating rounds per side on 2 January 2027.

| Mean per round of 4 flows | Reference harness | This package |
| ------------------------- | ----------------- | ------------ |
| Flows passed (all rounds) | 12/12             | 12/12        |
| Wall time                 | 263.7 s           | 181.6 s      |
| Model time                | 180.4 s           | 116.3 s      |
| Tool time                 | 89.1 s            | 73.2 s       |
| Model requests            | 102               | 58           |
| Cost                      | $0.01316          | $0.01216     |

This package's runs made no timed waits. Their 6 condition waits were all for loaders that did real work (about 5 s
each), and no settle took over 6 s. Model requests and model time vary from round to round with the model's choices.

## Simulations

### Setup

Four simulations compare this package with the reference harness it follows. Speed, CPU and memory runs use Docker
limited to 1 vCPU and 2 GB (`--cpus=1 --memory=2g --memory-swap=2g`), with identical flags for both sides.

- **Paced replay:** 4 web flows from recorded model turns, with the recorded model wait before each call.
- **Stress replay:** the same flows with no model wait.
- **25-flow suite:** 17 local app flows with hand-written plans and 8 live web flows. The app flows are defined in
  `tests/conformance/suite-25/`.
- **Fixture suites:** 55 scenarios on local fixture pages (text-first replies, settling, ref deltas, shadow DOM and
  iframes, regressions).

The comparison runners and their recordings are not part of this repository.

### Results

One of the 4 web flows runs on a live public demo site whose pages and data change between runs. Its failures were
the same on both sides, so it is counted separately.

| Run                                 | Reference harness | This package |
| ----------------------------------- | ----------------- | ------------ |
| 3 stable web flows, paced, 3 reps   | 9/9               | 9/9          |
| 3 stable web flows, no wait, 6 reps | 16/18             | 18/18        |
| Live-demo web flow, no wait, 6 reps | 4/6               | 3/6          |
| 25-flow suite                       | 25/25             | 24/25        |
| Fixture suites, 2 runs              | 51/55             | 51/55        |

- The reference harness's 2 stable-flow failures are a popup race at zero model wait: the tab list is read before
  the popup from the previous click is listed. This package has the same race.
- The suite miss is the live-demo flow, which found a modal missing from the live data.
- Fixture-suite replies are identical except one: on a click inside a scaled iframe, the reference harness answers
  "Click outcome unknown" although the click landed. This package answers that the action completed.

Resource totals over the 3 stable flows:

| Metric                          | Paced: reference | Paced: this package | No wait: reference | No wait: this package |
| ------------------------------- | ---------------- | ------------------- | ------------------ | --------------------- |
| Harness CPU                     | 14.1 s           | 12.8 s              | 30.3 s             | 29.4 s                |
| Harness peak memory (PSS), mean | 139.1 MiB        | 135.1 MiB           | 171.4 MiB          | 161.0 MiB             |
| Chromium CPU                    | 23.6 s           | 23.3 s              | 46.4 s             | 47.3 s                |
| Container peak memory, mean     | 470.2 MiB        | 467.5 MiB           | 547.6 MiB          | 530.8 MiB             |
| Wall                            | 487.5 s          | 486.5 s             | 248.7 s            | 247.9 s               |

Chromium CPU for one flow varies by up to 35% between repetitions, and its per-flow ranges overlap between the two
sides. Fixture-suite timings are within 2% per suite.
