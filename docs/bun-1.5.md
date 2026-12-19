# Bun 1.5.0 lint and manager decisions

Measured on MagicKites `7c1e104` for [#387](https://github.com/jatmn/MagicKites/issues/387).
The [dashboard browser requirements](../apps/web/README.md) cover native theme colors.

## Keep oxlint 1.98.0

With the same `.oxlintrc.json` and 313 files, `bun lint --no-script` reported
all 2,687 baseline diagnostics plus ten more.

- Five `react/jsx-key` reports in `runner-detail.tsx` flag `MissingDash` values
  in tuples. The list renders a `Stat` keyed by label around each value.
- Four `jsx-a11y/prefer-tag-over-role` reports flag labeled inline SVGs in
  `api-usage.tsx`, `ui/phase-timeline.tsx`, `usage-history.tsx` and `usage.tsx`.
  An `<img>` cannot contain the shapes these charts render.
- One `unicorn/consistent-function-scoping` report is valid. The recursive
  `findDetails` helper in `usage.test.tsx` could move outside its test.

Switching would require exceptions or unnecessary UI changes for nine reports.
It would also lose coverage with the current config. In an `Error` subclass
constructor, only oxlint flagged a redundant `Error.captureStackTrace(this, CustomError)`
after `super(message)`. Revisit when the rules agree on these cases.
Leave `--type-aware` off. It added 956 findings, including 22 for
`no-floating-promises`, which need review before enabling the rule under the
[lint policy](../AGENTS.md#checks-before-pushing).

## Keep the bundled JavaScript manager

The ahead-of-time (AOT) executable cut image size and startup time. It used
slightly more resident memory after startup. Keep the current image while
`bun compile` is experimental. The local smoke test covered an empty fleet,
and a switch would also require replacing the `bun -e` image check in
`scripts/verify.sh` before dropping the CLI.

| Bun 1.5.0 on Linux AMD64 |     Image | Listening | Schema ready | Resident memory |
| ------------------------ | --------: | --------: | -----------: | --------------: |
| Current Dockerfile       | 169.2 MiB |   21.7 ms |      58.2 ms |        41.6 MiB |
| AOT without the Bun CLI  | 104.6 MiB |    4.6 ms |      33.6 ms |        43.0 MiB |

The trial used `bun compile apps/manager/server/main.ts --minify --keep-names`
on Debian 13 distroless with the same files in `/app/web`. Image size is
Docker's uncompressed size. Times and memory are medians over ten starts
per image in alternating order after warming each local libSQL database.
We timed each log event from container start and sampled resident memory
one second after `schema-ready`.

Both images ran as the non-root manager user, exited 64 on missing config,
read the license and dashboard, returned 401 for an anonymous session and
shut down cleanly. Brotli and gzip responses decoded to the original JS and
CSS. The containers had only loopback networking and provider writes were off.

## Keep static asset precompression

On the same 27 eligible dashboard assets, median Brotli time fell from
59.9 ms on Bun 1.4.4 to 7.5 ms on 1.5.0. Each of 16 passes per runtime used
the same settings as `loadAssets` (quality 9, text mode and input size hint). Every compressed asset
round-tripped. The full `loadAssets` pass, including gzip and disk reads,
fell from 83.2 ms to 13.0 ms.

## Idle CPU

With the same JS bundle, no requests and no pools, manager CPU time over
120 seconds fell from 222 ms on Bun 1.4.4 to 186 ms on 1.5.0. The AOT
manager used 72 ms. These are container CPU deltas excluding libSQL.
The difference between the two JS runs was just 0.03 percentage points of
one core. Background timers still ran, so this sample cannot isolate the
effect of the runtime's idle loop.
