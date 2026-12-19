# Agent Rules

Follow these rules for every change in this repository. For any dashboard change under `apps/web/`, also read and follow [apps/web/AGENTS.md](apps/web/AGENTS.md).

## Repository basics

- **Layout:** `apps/web` (dashboard UI), `apps/manager/{auth,fleet,server}` (manager API, server, image), `packages/control/{activity,budget,drain,engine,loop,routing,schedule,store}` (control plane), `packages/metrics`, `packages/providers`, `runner/` (runner image and scripts), `tools/` (release and preflight CLI), `scripts/` (lint and verification), `tests/`, and `docs/`.
- **Build and test:** Use Bun `1.5.0`. Run `bun run lint` at the repo root, `bun run check` and `bun test` in affected packages, `bun run build` in `apps/web` for dashboard changes, or `bash scripts/verify.sh packages` for all packages. Image and integration checks run via `bash scripts/verify.sh {runner|runner-image|manager|control-store}`.
- **Titles:** Use conventional-commit titles in plain language (for example `feat(web): ...`, `fix(control): ...`, `docs(agents): ...`, `ci: ...`).

## Checks before pushing

- Run `bun run lint` before pushing, plus `bun run check` and `bun test` in every affected package.
- Never add a lint or type suppression (`@ts-ignore`, `@ts-expect-error`, `oxlint-disable*`, `eslint-disable*`, `bun-fmt-ignore`, `prettier-ignore`) to get CI green. Any justified suppression must include an inline reason on the same or immediately preceding line.
- Never raise counts or budgets in `scripts/lint-baseline.json`. When you clear existing violations, run `bun scripts/lint.ts --update-baseline` to lock in the lower baseline. The one exception is the PR that adds a new web rule: it records that rule's existing violations once with `bun scripts/lint.ts --update-baseline --record-new-rule=<rule>`, which refuses any rule the baseline has ever recorded (it keeps their names in `web.knownRules`). Never hand-edit the file.

## Test cost and review

- Aim for 30 nonblank test and fixture lines per 100 production lines across MagicKites. Run `bun scripts/test-cost.ts` to inspect the diff. Follow the [test cost policy](docs/test-cost.md) when lint asks for a `Test cost:` explanation.
- Find the existing owner, case and fixture first. Extend the nearest case for each distinct failure. Use the existing manager operations, provider clients in `packages/providers/`, control engine and store contracts, and dashboard primitives. Explain why reuse is impossible before adding a second implementation, harness or fixture.
- Test a behavior at its cheapest reliable layer. Preserve checks that need a real database, process or image. Prefer a clock or completion signal over sleeps. Never pad production, weaken assertions, add retries or raise timeouts to meet a metric.
- Pullfrog, CodeRabbit, Copilot and human reviewers should flag duplicated setup, unrelated rewrites, avoidable waits, repeated startup and lost assertions. Cite the changed line, the existing helper or check and the smaller fix. Compare the same case on base and head before claiming a slowdown. Never request deletion solely for size.
- When monitoring a PR, treat a current GitHub Actions test cost `CHANGES_REQUESTED` as blocking. Check the latest head, description, required checks and open reviews after the fix. An advisory calls for inspection. For cleanup, identify the surviving assertion or the retired behavior.

## Bun native, fast tools

- Use Bun for installs, scripts, type-checking (`bun check`), formatting (`bun fmt`), and tests (`bun test`).
- Use the fastest native option for other tooling, Rust first (such as `oxlint`), then other compiled native binaries (`shellcheck`, `actionlint`, `hadolint`).
- Any Node-based tool requires an explicit justification in the PR description.

## Use the stack first and reuse styles and components

- Build with the repository's existing stack, shared primitives, styles, and tokens instead of adding one-off markup, custom CSS, or parallel frameworks.
- Reuse existing shared styles and components before creating anything new. Dashboard UI rules are enforced in CI and documented in [apps/web/AGENTS.md](apps/web/AGENTS.md). In short:
  - Build dashboard pages from the shared primitives in `apps/web/ui/`. If one is missing, add it there instead of writing page-local markup.
  - Surfaces are `Card` (sections), `StatCard` (KPIs) and `Panel` (nested panels) on their own surface tokens; never a bordered, rounded, filled `<div>`.
  - Notices are `Alert`, Needs attention lists are `AttentionList`, switches are `Switch` / `LabeledSwitch`, and grouped table parent rows are `TableRow variant="group"`.
  - Never hard-code colors. Use design tokens that work in both the light and dark themes, and review every changed page in both themes before pushing.
  - Format currency, durations, hours, dates and runner sizes with the shared helpers in `apps/web/format.ts`.
  - Do not add page-level controls that duplicate the global chrome, such as a Refresh button.
  - Use the one shared `Disclosure` / `TechnicalDetails`, never raw `<details>`/`<summary>`. Table cells never contain a disclosure.

## Public repo rule

- Never commit real deployment domains, hostnames, IPs, account or resource IDs, image digests, tokens, secrets, or screenshots.
- Use `example.org` and clearly synthetic placeholder values in docs, tests, and examples.

## PR text

- One problem per PR.
- Use a conventional-commit title in plain language.
- State the problem in a sentence or two, summarize what changed, and describe how it was verified. "Tests pass" alone is not verification.

## Docs

- Write only what the code cannot show.
- Rewrite or remove stale text instead of appending another account.
