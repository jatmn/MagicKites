# Contributing

Thanks for helping with MagicKites. Every change follows the rules in
[AGENTS.md](AGENTS.md). Dashboard changes under `apps/web/` also follow
[apps/web/AGENTS.md](apps/web/AGENTS.md). Both files apply to people and coding
agents alike.

## Before you open a pull request

The checks to run, the lint-baseline and suppression rules, the public-repo
rule and the pull request text rules are in [AGENTS.md](AGENTS.md).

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
