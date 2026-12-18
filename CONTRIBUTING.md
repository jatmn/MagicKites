# Contributing

Thanks for helping with MagicKites. Every change follows the rules in
[AGENTS.md](AGENTS.md). Dashboard changes under `apps/web/` also follow
[apps/web/AGENTS.md](apps/web/AGENTS.md). Both files apply to people and coding
agents alike.

## Before you open a pull request

- Use Bun 1.4.4. Run `bun run lint` at the repository root, and `bun run check`
  and `bun test` in every package you changed. For dashboard changes, also run
  `bun run build` in `apps/web`. `bash scripts/verify.sh packages` runs the
  checks for every package.
- Never raise `scripts/lint-baseline.json` and never add a lint or type
  suppression to get CI green. After you fix existing violations, run
  `bun scripts/lint.ts --update-baseline` to lock in the lower counts.
- Never commit real domains, hostnames, IPs, account or resource IDs, tokens,
  or screenshots. Use `example.org` and synthetic values.

## Dashboard rules

`bun run lint` enforces most of these. The details are in
[apps/web/AGENTS.md](apps/web/AGENTS.md).

- Build pages from the shared primitives in `apps/web/ui/`. If one is missing,
  add it there with a test instead of writing page-local markup or CSS.
- Never hard-code colors. Use design tokens that work in both the light and
  dark themes, and check both themes before pushing.
- Format currency, durations, hours, dates and runner sizes with the helpers in
  `apps/web/format.ts`.
- Do not add page-level controls that duplicate the global chrome, such as a
  Refresh button.
- Use the one shared disclosure component. Table cells never contain a
  disclosure; row details open a `DetailsSheet`.

## Pull requests

- Solve one problem per pull request.
- Use a conventional-commit title in plain language, such as
  `fix(web): ...` or `docs(agents): ...`.
- State the problem in a sentence or two, summarize what changed, and describe
  how you verified it. "Tests pass" alone is not verification.
