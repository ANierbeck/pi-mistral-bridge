# Contributing

Thanks for considering a contribution. This project drives the official Mistral
Vibe harness (`vibe-acp`) from inside Pi. It is small, security-sensitive and
moves with two external tools, so the rules below are strict on purpose. They
exist to keep every change reviewable, not to put you off.

Contributions are welcome in English; please keep code comments, commit messages
and PR text in English too.

## Before you start

- **Small, obvious fixes** (typo, one-line bug, a missing test): open a PR
  directly.
- **Anything that changes behaviour** (a new command, a new config key, a
  protocol change): open an issue first and describe the problem, not only the
  solution. A short discussion saves you a rewritten PR.
- **Questions and ideas** are welcome as issues too.
- **Security problems:** please do not open a public issue or post details in
  any public place. Use GitHub's private vulnerability reporting: on the
  repository page, open **Security → Advisories → Report a vulnerability**.

## The rules that matter most

1. **One problem per pull request.** A bug fix, a feature, a refactor and a
   docs change are four pull requests. A large feature is a chain of small
   ones, each of which leaves `main` green. If your PR needs the word "also" in
   its title, split it. **A PR that mixes several problems is declined with the
   request to split it**; the pieces are then reviewed one by one. This is
   about reviewability, not about the quality of your work.
2. **Stay on the sanctioned path.** The bridge talks to Mistral only through the
   `vibe-acp` process and the Agent Client Protocol. A change must not read or
   copy Vibe's credentials, call Mistral's HTTP API, spoof a client identity,
   patch Vibe, disable Vibe's telemetry or usage reporting, register, rename or
   shadow a Pi provider the bridge does not own, or write Pi's or Vibe's own
   configuration files.
3. **No hardcoded Mistral models** in shipped source or defaults. The model list
   comes from what `vibe-acp` reports. Tests may use model names freely.
4. **Vibe-specific protocol details live in `src/vibe-protocol.ts`.** Do not
   depend on Vibe's internals or on-disk formats.
5. **Keep the runtime dependency set minimal.** A new runtime dependency needs a
   justification in the commit body.

The full set of project rules, including the security invariants of the bridge,
is in [AGENTS.md](AGENTS.md). Read it before a larger change. Where this file
and `AGENTS.md` differ, `AGENTS.md` wins.

## Plan and decision first, code second

For a behaviour change, the first commits of the PR are:

1. A **plan** in `docs/plans/YYYY-MM-DD-<topic>.md` for exactly one problem:
   status, problem, solution, open decisions, and what the claims were verified
   against.
2. An **ADR** in `docs/adr/` with status **Proposed** if the change makes an
   architecture decision. Use the next free number; the maintainer may
   renumber it when merging. An accepted ADR is never edited afterwards, so do
   not touch existing accepted ADRs; write a new one that cites them.

Research notes and measurements go to `docs/research/`, not into the plan.

## Tests: red first

- **Every bug fix and feature has a test that you saw fail first.** Commit the
  failing test before the fix when you can, and show the failure in the PR text
  (the test name and the assertion that failed). A test that has never failed
  is untested.
- Unit tests never touch the network and never start the real `vibe-acp`. The
  ACP side is tested against an in-process fake agent, the MCP bridge against a
  real MCP client on loopback.
- Tests against the real `vibe-acp` use the maintainer's Mistral allowance. They
  run only with `MISTRAL_BRIDGE_IT=1`, never in CI, and only after the
  maintainer agreed to that specific run. Do not run them yourself and do not
  add tests that need them to pass.
- Fixtures and snapshots are synthetic. Never commit real prompts, session
  content, API keys, tokens or paths from your machine.
- Coverage thresholds in `vitest.config.ts` are floors and are never lowered.
  If your change drops coverage, add tests.

## Gates before every commit

After `npm ci`, run these before every commit:

```bash
npm run typecheck
npm run lint
npm run format:check
npx vitest run
```

Before you push, also run:

```bash
npm run test:coverage
npm run build
```

`npm install` wires the pre-push hook that scans every pushed commit for
forbidden references (`scripts/forbidden-patterns.ts`, for example
home-directory paths, private hosts and webhook URLs) and, when `gitleaks` is
installed, for credentials. The repository is public, so every push is a publication. Do not bypass
the hook (`--no-verify`); fix the offending commit instead.

## Commits and pull requests

- Conventional-Commits prefixes: `fix:`, `feat:`, `test:`, `docs:`,
  `refactor:`, `chore:`.
- The commit body explains **why** (the problem, the symptom, the evidence),
  not only what. Related changes go into one commit rather than many tiny ones.
- Fill in the pull request template. It asks for the problem, the solution, the
  red evidence, the gates and an AI-assistance statement.
- **Linking issues:** write `refs #123`. Do not use `closes`, `fixes` or
  `resolves` followed by an issue number unless the issue should be closed by
  the merge. Issues fixed by a release are closed by the maintainer after the
  release.
- Branch from `origin/main`: `feat/…`, `fix/…`, `docs/…`. Merged branches are
  deleted automatically.
- Keep a PR rebased on `main`; it must be up to date to merge.

## Use of AI tools

AI-assisted contributions are welcome, and we use them ourselves. What we ask
is honesty and ownership:

- **Say so.** The PR template has an "AI assistance" section. State whether AI
  tools helped, which tool and model if you know them, and in what role
  (drafting code, writing tests, reviewing, none).
- **You are responsible for the change.** You have read every line, run the
  gates yourself, and can explain the change in review. "The model wrote it" is
  not an answer to a review comment.
- **Check the claims.** A PR title or body that promises something (a fix, a
  new command, an option) must be backed by what the code does. Show it: the
  red test, or the command and its output.
- Commits written mostly by an AI tool should carry an `Assisted-by:` trailer
  naming the tool, for example `Assisted-by: <tool> (<model>)`.
- Do not open many PRs in a short time. Quantity is not what we are looking
  for, and several parallel PRs on one topic get less attention than one good
  one.

## What to expect in review

The maintainer checks your PR out locally, runs all gates, and tests what the
PR claims against the running code, not only against CI. Expect questions about
consumers of the code you changed. Findings from review bots are read and
answered too. Review feedback is meant constructively; we assume good faith and
ask the same of you.

If a PR mixes several problems, the maintainer declines it with a comment that
names the pieces and asks you to split it. Closing is not a rejection of the
idea: each piece is welcome as its own PR, and the original discussion and
commits stay available for you to reuse. Pieces that arrive separately are
reviewed on their own merits and usually move quickly.

In rare cases the maintainer may instead rebase or take over parts of a PR
(for example for a release deadline or an unresponsive author). Authorship is
kept for the commits that are taken over, and the PR is closed with a comment
saying what was taken over and what was not.

Releases are decided by the maintainer. Contributors do not tag, publish or
release.
