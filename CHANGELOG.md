# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
Semantic Versioning.

## Unreleased

### Changed

- The primary verification target is `vibe-acp` 3.2.10. It is checked by source
  inspection and the unit suite only; no real 3.2.10 session has been run yet.
  `vibe-acp` 3.2.3 keeps working, and there is no minimum-version check.
- Permission answers the bridge gives on its own match Vibe's exact option ids
  and no longer fall back to the option kind; a request without the wanted id is
  answered `cancelled` (ADR-0044). This covers provider mode and AskVibe's
  headless, session-grant and "Allow always" answers, with two AskVibe
  specifics: a session grant does not cover a request without `allow_once`, so
  the dialog is shown, and a headless request that cannot be allowed is answered
  `reject_once` when that is offered. `vibe-acp` 3.2.10 offers
  `allow_once_outside_workspace` with the kind of `allow_once`, so the fallback
  could have granted access outside the workspace. The one exception is a
  provider-mode `read_file` call admitted by `providerAllowedReadPaths`. A pick
  in the AskVibe dialog is answered as picked.
- A provider-mode read is also checked against the locations the permission
  request carries, and `allow_once_outside_workspace` needs them (ADR-0044).
- A rebuild transcript replays each past tool call and its output as one
  `[bridge record]` in the bridge's voice, after the assistant message that
  made it, instead of the `--- past tool call/result ---` sections that models
  wrote back as text (ADR-0040). The dead-turn detector also matches a
  `[bridge record]` line, and keeps matching the old shapes. Whether this
  lowers imitation is unknown: a 20-prompt comparison did not reproduce
  imitation with either format.
- Documentation correction (ADR-0037): in print and JSON mode the output of
  the bridge's commands arrives on stderr, because Pi redirects stdout in
  non-interactive modes. TUI and RPC mode show it through `ui.notify`. This
  corrects the documentation; the bridge's behaviour is unchanged.
- Documentation corrections from the post-0.6.0 audit: the
  `registryContextWindowFor` and `renderContent` comments now match the code,
  and the README integration-run note marks the usage double-count as fixed by
  ADR-0038.

### Fixed

- AskVibe (ADR-0004) missed read paths in permission previews and the
  changed-files list: Vibe serializes effect inputs by alias, so
  `FileReadEffectInput.file_path` arrives on the wire as `filePath`, which the
  rawInput readers in `src/ask-vibe.ts` did not recognize. Both now read
  `filePath` first and fall back to `file_path`; the permission preview label
  names the key actually read. Wire-key behaviour verified against vibe-acp
  3.2.3 and 3.2.10 source (see
  `docs/research/2027-01-01-askvibe-rawinput-wire-keys.md`); no live ACP
  integration run was performed. Found during the provider-mode permission
  review.
- AskVibe no longer shows raw control characters from Vibe-controlled text in
  the permission dialog (title, option labels, preview), the files-touched list,
  error texts and the result details: they appear as visible escapes. This also
  covers invisible Unicode format characters (bidirectional overrides, zero
  width and tag characters). A multi-line command therefore shows as one line
  with literal `\n`. Option labels that would read the same are numbered. The
  streamed answer is unchanged. A permission request whose tool call was not
  announced, or was announced without input, now shows the requested path in
  its preview.
- An otherwise allowed provider-mode permission request whose options omit the
  wanted exact optionId is still answered `cancelled`, but no longer silently:
  exactly one sanitised error `permission-anomaly` record with constant text is
  emitted, and the existing error sink provides the rate-limited UI
  notification (ADR-0047; Sourcery PR #152 finding 3). A rejected
  request keeps its single rejection anomaly and is not logged twice.
- On win32, a provider-mode read whose raw path uses the MSYS drive form
  (`/c/tmp/x`, `/C/tmp/x`, `/c`) is now rejected (fails closed) instead
  of being checked as one string while Vibe folds it to a native drive path
  (`C:/tmp/x`) before opening (Sourcery 5117155382, Fix A; Proposed ADR-0046).
  POSIX behaviour is unchanged: the same strings remain ordinary absolute
  paths there.
- Security: a provider-mode read of a denied file or directory could be
  allowed when its path was spelled differently from the deny entry in a way the
  default macOS filesystem ignores, for example U+017F for `s` in `auth.json`,
  a ligature, or a decomposed accent. It needed a `providerAllowedReadPaths`
  entry that covers the denied entry; the default is not affected. 0.2.0 to
  0.6.0 have the gap. The deny comparison now uses Unicode case folding and
  normalization; the allowed comparison is unchanged (ADR-0045).
- The README and `VIBE_VERSION_VERIFIED` no longer name 3.1.4 as the primary
  verification target (see the 3.2.10 entry above). The config error for a
  `toolPreTimeoutMs` above 60000 now says that the 60 s budget was observed on
  3.1.4; it has not been re-measured on a later version.
- A response that wrote a tool call as text under a line that is exactly
  `[run_typescript]` is now detected as a dead turn and gets the corrective
  prompt, like the `--- run_typescript ---` form. Before, it ended as a normal
  turn and nothing ran (ADR-0043).
- A dead turn in a request without Pi tools (compaction, branch summary) can
  recover: the corrective prompt asks for a plain-text answer instead of tool
  calls. Before, such a request always ended as an error unless the model
  called `read_file` (ADR-0042).
- Best-effort redaction no longer misses these credential shapes on screen, in
  error records and in the debug logs: an `Authorization` credential on the line
  after `Basic`, `Digest`, `Token`, `ApiKey`, `=` or a single scheme word,
  `token=` on the next line, a tab inside a `token=` value,
  `token`/`secret`/`password`/`api_key` assignments inside escaped JSON,
  `Cookie` and `Set-Cookie` headers, header pairs with an unquoted name,
  lower-case `bearer`, a value behind words such as `Bearer token …`,
  `Bearer token: …` or `Bearer Bearer …`, and control characters or an ANSI
  sequence as the only separator behind `Bearer`/`Basic` or before `sk-`, and a
  credential head behind an unterminated terminal title sequence, which lost its
  first letter. The debug logs now also
  redact `token`/`secret`/`password`/`api_key` assignments and `sk-` keys. More
  text than the credential can be redacted.
- Best-effort redaction also covers these shapes, which it missed before:
  `secret_key` and `secret_access_key` assignments (also
  `AWS_SECRET_ACCESS_KEY`), `apikey x` and `api_key x` when `x` looks like a
  key, an encoded separator (`access_token%3Dx`, following `&` parameters are
  kept), a quoted value with spaces (up to the closing quote, else to the end of
  the line), the part of a URL in front of the `@`, `Basic x` outside a header
  when `x` looks like a key, `Bearer: x` and `Bearer "x"`, and, in the debug
  logs, the string value of a property named like an assignment
  (`{ api_key: "x" }`).
- It also covers `access_key`, `access_key_id` and `private_key` (and their
  `-` and camel-case spellings), PEM private key blocks, a `'` inside an
  encoded value, a value announced behind a word that an assignment takes
  (`token: apikey x`), and, in the debug logs, name/value pairs with a
  credential name (`x-api-key`, `GITHUB_TOKEN`). `progressToken`, `nextToken`
  and `pageToken` are not treated as credentials.
- It also covers PGP private key blocks and name/value pairs written as text
  (`{"name":"MISTRAL_API_KEY","value":"x"}`, YAML `- name: DB_PASSWORD` with
  `value: x`) for upper-case credential variable names and `x-api-key`.
  Punctuation behind the closing quote of an encoded value is kept.
- Redaction is linear on large input. Before, the `token=` pattern was quadratic
  (40,000 characters without a space took 1.5 s), and so was removing
  unterminated terminal title sequences.
- The text of a dead response no longer stays in the delivered message, where
  invented tool calls and results read as real ones to another model and to
  compaction: it is replaced in place by the notice `mistral-bridge: removed
  text that wrote tool calls or results as plain text. Nothing in it was
  executed.` (ADR-0041). Thinking blocks and tool calls are unchanged. The text
  is still visible while it streams.
- A dead turn no longer ends silently after its corrective prompt (ADR-0039):
  the turn ends as an error unless the corrective response issues a Pi tool
  call or calls the `read_file` builtin (it runs inside Vibe and never becomes
  a Pi tool call); other Vibe activity such as tool discovery or a compaction
  does not count. A response the detector matches is still an error, and an
  abort keeps winning. The detector additionally treats
  a `--- run_typescript ---` header line as imitation evidence. The dead
  response's content blocks are recorded in a content-free
  `mistral-bridge.dead-turn` diagnostic (indices only) and left out of rebuild
  transcripts — tool calls are never left out, and a message with nothing left
  is dropped.
- When the tool guide of a rebuild cannot list some served tools (their name or
  a property name does not fit a code span), it now tells the model to look
  them up with `search_tool_functions`; before, it said the listed signatures
  made that search unnecessary and, with no tool listed, gave no way to reach
  them. The guide for a fully listed tool set is unchanged.
- Pi's session totals no longer count a model call twice when a message brings
  no new token counters (Vibe repeated them, the message was delivered before
  its counters arrived, or the prompt streamed none): such a message now reports
  `usage.input`, `usage.output` and `usage.cacheRead` as `0` and keeps
  `usage.totalTokens` (ADR-0038).
- The provider-name collision error and the doctor/models output now say that
  `providerName` collides with a Pi builtin provider name, which is all the
  bridge checks; they no longer suggest that names from `models.json` or other
  extensions are detected.
- An aborted `ask_vibe` run now returns the answer streamed before the abort,
  capped like a complete answer, and the files Vibe touched, instead of only
  announcing it. This applies however the aborted run ends: Vibe cancels, the
  abort watchdog fires because `session/cancel` hangs, or Vibe exits or fails
  the prompt (the error keeps its classification). Without streamed text the
  result no longer mentions a partial answer.
- The doctor report's `debug log` line now says that Authorization values and
  tokens are redacted on a best-effort basis and that a log should be checked
  before sharing, instead of `redacted`: the debug logs hold prompts, tool input
  and output and any other secret in them as they are.
- Both debug logs (ACP and MCP bridge) now redact Authorization values, not only
  registered secrets and `Bearer` values (AGENTS.md §15). Previously a `Basic`
  or `ApiKey` credential stayed in clear text in the 0600 log file. Records are
  redacted before they are serialised: properties and name/value header pairs
  named `…authorization`, and in logged text the rest of a line after
  `…authorization:` or `=` (and the next line when it ends in `Bearer`). A
  logged string containing a textual name/value pair with a quoted
  `'…authorization'` header name is redacted as a whole. Property names that
  redact to the same text are numbered, so none is dropped. This is best effort:
  it can redact too much and it can miss a credential, for example behind an
  unquoted header name (`name: Authorization`), after a scheme other than
  `Bearer` with the token on the next line, or after a lower-case `bearer`
  outside an authorization line. Check a log before sharing it.
- Error records and diagnostic output redact, on a best-effort basis, the rest
  of the line after `…authorization:` or `=`, and the next line when it ends in
  `Bearer`. Previously only the first word of the value was redacted, so
  `Authorization: Basic …` kept the credential in the error log, which is
  written even with `debug` off. `Bearer` is still named when its token is the
  whole value. A message holding a textual name/value pair with a quoted
  `'…authorization'` header name is redacted as a whole, whether or not the
  property names are quoted (`name: 'Authorization'` was missed). In an error
  record, ANSI sequences are now removed before redaction, control characters
  directly behind `Bearer` become a space, and all other control characters are
  removed as before; before, those behind `Bearer` were removed too, so
  `Bearer<TAB>token` was recorded as `Bearertoken` with the token in clear.
  Not covered, among others: an unquoted header name (`name: Authorization`), an
  `sk-` key separated from the word before it only by a control character, and
  an ANSI sequence as the only separator between `Bearer` and its token.
- `sanitizeInheritedEnv` dropped an inherited `VIBE_*` key only on the exact
  uppercase prefix, but Vibe parses its environment case-insensitively: an
  inherited lowercase `vibe_enable_auto_approve=true` (likewise
  `vibe_enabled_tools`, `vibe_default_approval_policy`) sorted after the
  bridge-set uppercase key and overrode it in the `vibe-acp` child —
  auto-approve in provider mode, which AGENTS.md §15 forbids. The prefix match
  is now case-insensitive; `VIBE_HOME` passes through in any casing, unchanged.
  Affected releases: 0.1.0 through 0.6.0 (introduced in `ff367c3`). See
  docs/research/2027-01-01-inherited-env-case-sensitivity.md.
- The provider-mode read deny list covers the directory of every casing of an
  inherited `VIBE_HOME`, because every casing reaches `vibe-acp`; before, only
  the uppercase one was denied. The internal check that the bridge never sets
  `VIBE_HOME` now also matches any casing and an overwritten inherited value.

### Security

- Provider mode could auto-allow a `read_file` call whose raw path argument
  Vibe opens differently than every reported location suggests: all reported
  locations are built from the raw argument without expanding `~` or stripping
  whitespace, while Vibe's permission resolver strips Python whitespace and
  home-expands before opening the file. With the session cwd under an allowed
  `providerAllowedReadPaths` prefix, a home-spelled or whitespace-padded path
  could be answered `allow_once` for a file outside the allowlist or under the
  deny list. Affected versions include 0.6.0, with vibe-acp 3.2.3 (no request
  locations) and 3.2.10 (request locations built from the same raw argument on
  local sessions). Fixed by checking the raw `filePath` argument of every
  non-bridge read auto-allow and failing closed when none carries one
  (ADR-0044, amended 2027-01-01). The recorded and request `filePath` must also
  be identical when both carry one, and the raw `filePath` itself must pass the
  read allowlist (a relative one is resolved against the session cwd and checked
  when the request carries no locations). Source inspection and unit tests only;
  no live run.
- Credential redaction of errors, screen output and debug logs left credential
  values visible for nested quoted assignments, for an announced key value
  ending in a `Bearer` head, and (debug log) for name/value pairs split by
  control sequences. Affected versions include 0.6.0. These are fixed. The
  fixes fail closed and so redact more than before. Further limitations remain,
  see docs/research/2026-12-31-redaction-leak-fixes.md.

### Dependencies

- Bundled `@agentclientprotocol/sdk` 2.15.0 -> 2.16.1 (Dependabot minor bump,
  PR #145); covered by the unit suite and the build.
- Dev tooling only: `@stryker-mutator/core` and
  `@stryker-mutator/vitest-runner` 10.1.1 are added for the nightly, report-only
  mutation job.
- Dev tooling only: two overrides under `@stryker-mutator/core` resolve
  `minimatch` to `^11.0.13` (core requires `~10.2.4`; 10.2.6 is in the
  GHSA-g3hv-75wg-m249 and GHSA-c859-jr93-m5j4 ranges) and hold
  `typed-rest-client` at 2.3.0 (2.3.1 pins a `qs` with open advisories).
- Dev tooling only in this repository's install: the lock file moves `ws` to
  8.23.4, and `overrides` pin `minimatch` to 11.0.31 and
  `@isaacs/nonrecursive-glob-match` to 1.1.14
  (`npm audit` is clean again; see
  `docs/research/2027-01-01-dependency-audit.md`).

## 0.6.0 - 2026-12-26

### Added

- Every assistant message of a started prompt carries a content-free
  `mistral-bridge.request` diagnostic (ADR-0034): the turn flow (`delta`,
  `tool-results`, `rebuild`), the rebuild reason, and how many characters
  were sent or cut from the transcript.
- The same diagnostic records the cost data (ADR-0034): `billed` (the
  uncapped growth of Vibe's token counters since the previous message of
  the ACP session — the figure to sum for cost), `contextReading` and the
  `omittedTokens` estimate a cut rebuild adds to the reading.
- `billed` keeps its own cumulative counter baseline: a prompt that streamed
  no `usage_update` feeds its response usage only if it is the session's first
  prompt and nothing has been counted yet, because on vibe-acp 3.2.3 a 2nd+
  prompt's response is the per-prompt delta and storing it as a baseline would
  inflate the next snapshot's growth (the next `usage_update` covers that
  growth).

### Fixed

- A rebuild no longer cuts Pi's history to a fixed 200,000 characters, or every
  tool result to 2,000 characters. The cap is computed from a window: the
  context size Vibe reports for the new session, else the model's context
  window, limited by the window Pi's builtin registry lists for the same model
  id and by 400,000 tokens. Nothing is shortened while the history fits the cap
  (ADR-0033, ADR-0035).
- What a rebuild does cut is counted in the context reading (`totalTokens`,
  estimated at four characters per token), so Pi still sees the size of its own
  history and compacts.
- When Vibe compacts its history on its own, the bridge now asks Pi to compact
  too: from then until the ACP session is rebuilt, `usage.totalTokens` reports a
  full context, a `vibe-compaction` warning goes to the error log and the request
  diagnostic carries `vibeCompacted`. Pi acts on it through a message that ends
  normally, not an aborted or failed one. Before, the reading dropped below what
  Pi held, Pi did not compact and the histories drifted apart (ADR-0035, see
  README "Limitations"). Covered by tests against the fake agent only.
- When the ACP session a rebuild replaces was compacted, a compaction in the new
  session's first prompt leaves the reading as measured, whether or not Pi
  compacted in between, and a `vibe-compaction` warning says so. The histories of
  Pi and Vibe then differ until a later compaction is raised or the next rebuild
  (ADR-0036).
- The context size Vibe reports for a new session (its compaction threshold)
  arrives before the `session/new` response and was dropped before. It is now
  kept and is the window of the rebuild cap above (ADR-0035).
- A `vibe-acp` process that dies on its own after startup (crash, external kill)
  now leaves a `vibe-child-error` record with its exit code or signal in
  `errors-<pid>.jsonl` and an error notification in Pi's UI. Before, it was
  noted in the opt-in debug log only (ADR-0013). Two limits: if Pi shuts the
  bridge down before the exit is reported, no record is written; and when a
  signal (`SIGTERM`, `SIGHUP`) shuts Pi down and reaches `vibe-acp` too, the
  record can be written although nothing failed (from reading code and a test
  against the fake agent, not observed with the real process).

### Changed

- A rebuild can cost considerably more tokens than before: on a large-window
  model far more of the history is sent again.

### Dependencies

- Dev tooling only: the Pi devDependencies are aligned from 1.11.0 to 1.12.0 and
  the version-scoped `semver` override is removed; `pi-coding-agent` 1.12.0
  declares 7.8.6 itself (GHSA-rfgr-cjwv-66j6).

## 0.5.1 - 2026-12-23

### Fixed

- Rebuild prompts now render the ADR-0023 tool guide with the per-session
  MCP server name registered by `session/new`, so the documented
  `tools.mcp_<server>.pi__<name>` path matches the sandbox (ADR-0019/0023,
  refs #102).
- The rebuild-prompt tool hint now says callable names end in `pi__<name>`;
  the `<name>` placeholder was missing.
- The `discovery-slow` startup warning is reported once per first discovery,
  also when Pi runs the cache phase again while that discovery is still pending.

### Dependencies

- Bundled `@agentclientprotocol/sdk` 2.13.2 -> 2.15.0,
  `@modelcontextprotocol/sdk` 1.32.2 -> 1.32.3 and `hono` 4.13.21 -> 4.13.28.
- Dev tooling only: the Pi devDependencies are aligned from 1.10.0 to 1.11.0,
  and the scoped `minimatch` 11.0.10 overrides are removed. Only the override
  under `pi-coding-agent` was below that parent's declared version; every copy
  now resolves to 11.0.13, outside the GHSA-3924-r96c-gp9w range
  (11.0.6-11.0.9).
- Dev tooling only: a version-scoped override resolves `semver` under
  `pi-coding-agent` 1.11.0 to `>=7.8.6 <8` (7.8.5 is in the
  GHSA-rfgr-cjwv-66j6 range). It no longer applies once the Pi version changes.

## 0.5.0 - 2026-12-14

### Added

- `modelCache` (`mistral-bridge.json`, default `true`): the discovered model
  list is kept in Pi's own model store and served at startup. `false`
  ignores the stored snapshot, persists nothing and discovers on every start
  (ADR-0032).
- `/mistral-bridge.doctor` shows where the model list came from (stored
  snapshot or live discovery), its age and the `vibe-acp` version.
- A keep-alive indicator for silent first-action tool phases (ADR-0031): when
  a heartbeat beat is due while a Vibe tool call is active and no text or
  thinking block is open, the bridge opens a thinking block and emits one
  visible line, so such turns survive downstream first-token inactivity
  windows too and the user sees the wait. The synthetic block is not the
  model's own thinking and is filtered from history rendering. The 0.4.0
  limitation ("a tool phase that starts before any block is open gets no
  heartbeat") is gone.
- With `debug` on, every heartbeat beat and the keep-alive indicator are
  recorded as content-free `ev: "heartbeat"` entries (kind `indicator` /
  `beat`, ACP session id) in the bridge debug log; the indicator wording is
  never logged.

### Changed

- Startup no longer blocks on a `vibe-acp` discovery (issue #88). The provider
  is registered at once with a `refreshModels` callback: Pi's cache phase
  serves the stored list without spawning anything, the first start without a
  snapshot does one bounded discovery inside Pi's own model setup, and Pi's
  network phase refreshes the list. The Vibe alias is never persisted: the
  first turn after a cached start waits for one live discovery, and a model
  Vibe no longer lists fails its turn with a hint to run
  `/mistral-bridge.models refresh`. A context window learned from
  `usage_update.size` is persisted with the list.
- The Pi peer range is now `>=1.10.0` (was `*`): the model store and the
  `refreshModels` hook first shipped there.

### Fixed

- The `(N occurrences)` suffix stays inside the error-notification length
  limit: a message near the limit is trimmed so the running per-category
  total survives; the JSONL record keeps the raw message (issue #84).
- The stream heartbeat measures silence from the last Pi stream event, not
  from the last ACP event: Vibe's periodic `usage_update` ticks arrive as
  ACP events that map to no Pi event, so they silently re-armed the beat
  window and postponed beats past long silent tool phases (issue #85).
- Provider mode no longer rejects the Pi tool calls of a Vibe subagent
  (issue #91): `vibe-acp` 3.2.3 sends `session/request_permission` for
  subagent tool calls with the tool call ONLY inside the request, so the
  ADR-0006 mapping — which resolves the `toolCallId` through the preceding
  `tool_call` update — found nothing and answered `reject_once` for genuine
  bridge tools. The bridge now decides on the request's own tool call in that
  case — on the same `_meta.tool_name` field a `tool_call` update carries,
  never on the display `title` (wire evidence:
  docs/research/2026-12-14-subagent-permission-requests.md) — with the same
  checks: `allow_once` only for the session's own bridge tools (ADR-0019),
  never `allow_always`; everything else still fails closed.

## 0.4.0 - 2026-12-12

### Added

- A heartbeat gate in the provider stream: while a Vibe tool call is active,
  the current Pi stream is open and a text or thinking block is open, a
  silent stretch of `heartbeatIntervalMs` (new `mistral-bridge.json` key,
  default `60000`, `0` disables) emits one benign empty-delta event, so
  downstream stream-stall detectors (such as a proxy that aborts after
  180 s of silence) keep seeing liveness during long silent Vibe tool
  phases; the delivered message is unchanged. A tool phase that starts
  before any block is open gets no heartbeat — the beat has no invisible
  carrier event; the plan documents the limitation
  (`2026-12-12-provider-stream-heartbeat.md`).

### Fixed

- The bridge now follows a relocated Pi agent directory (`PI_CODING_AGENT_DIR`
  or `--agent-dir`). Before, the global `mistral-bridge.json`, the debug and
  error logs and the doctor report used `~/.pi/agent` regardless, so a
  relocated Pi silently ignored the user's bridge config. The provider read
  deny list also protected the wrong directory: `auth.json`, `sessions/` and
  the other entries of the relocated directory were not on it. It now covers
  the relocated directory and `~/.pi/agent`; the default read allowlist uses
  the relocated `skills/` and `npm/` (ADR-0029).

### Changed

- The rebuild-prompt tool guidance is an imperative mapping now: it names every
  Vibe-native tool that is disabled in provider mode (builtins, `process.*`,
  `skill`, agent/subagent/self), states that every call fails immediately with
  no approval path, forbids retries, and routes each need to its `pi__` tool.
  Models regularly burned turns on Vibe's denied builtins (ADR-0006/0011).
- Error notifications carry the running per-category total
  (`(N occurrences)`), including rate-limit-suppressed events, so a storm of
  identical anomalies still shows its size; the error log record is unchanged
  (ADR-0013).
- The Pi devDependencies (`pi-ai`, `pi-coding-agent`, `pi-tui`) are pinned to
  the exact version the bridge was checked against, now 1.10.0 (was `^1.8.0`).
  Dependabot no longer proposes `@earendil-works/*` updates; aligning with a new
  Pi is a deliberate round (AGENTS.md §10).
- Pi 1.9.1 and later put the model's name into the system prompt, so the prompt
  text now differs per model. A model switch still costs exactly one rebuild
  (new test).
- The bundled `@agentclientprotocol/sdk` moved from 2.12.1 to 2.13.2
  (in-range lock refresh, Dependabot); the unit suite, build and coverage
  thresholds were verified against it.

## 0.3.0 - 2026-12-08

### Changed

- AskVibe: choosing "Allow always" in the permission dialog is now honoured for
  the current Pi session instead of being silently answered "once". The user is
  asked once per tool; the grant is held in memory, ends with the Pi session and
  is never sent to Vibe or written to its config. Persisting options are labelled
  "(this Pi session)"; headless requests still reject (ADR-0028).
- Provider-mode MCP scopes each get their own loopback listener (own
  random port and token); a closed session's port refuses connections
  and a token is accepted only on its own scope's port (ADR-0018).
- Debug log records content-free MCP request events per scope: every
  bridge event carries a `scope` label (0 = default scope, then 1, 2, ...),
  plus `mcp_request` (HTTP method, JSON-RPC method, tool name),
  `tools_listed`, an `unauthorized` reason (`closed` / `missing` /
  `mismatch`) and a provider `session_scope` event linking the ACP
  session id to its scope. Never arguments, results, headers or tokens. The
  JSON-RPC method list of a batch is bounded to its first 20 entries (the
  true count is logged as `rpcCount`), and the log redacts the tokens of open
  scopes plus those of the 256 most recently closed ones instead of growing
  with every session rebuild.
- A late MCP tool-call wave (it arrives after the batch window, while the
  batch is with Pi) is attributed to the parked prompt of its own session's
  scope and delivered with it; before, it was dropped with an anomaly
  whenever several prompts were parked (ADR-0018).
- The provider-mode `VIBE_ENABLED_TOOLS` allowlist glob is now
  `<family>_[0-9]*_pi__*` (was `<server>_pi__*`), matching the per-session
  server names `<family>_<n>` and nothing else (ADR-0019).

- A failed background model refresh is reported as an error (not a warning):
  it keeps the previous model list, and ADR-0013 shows errors in the UI, so
  the stale list is visible. The doctor reports the failure too.

### Fixed

- A vibe-acp child that reports an `error` event after startup (for example
  EPIPE) is killed, not only marked dead: a child that keeps running used to
  outlive its dropped pool entry. The process-exit hook now SIGKILLs every
  child that has not exited, including one the watchdog already marked dead
  (AGENTS.md §15).
- The abort hook of a vibe-acp child is removed when the child exits, so a
  long-lived signal does not keep a listener per process. An abort while the
  child lives still kills it (discovery timeouts).
- An unauthorized MCP request is answered with `connection: close`: its body is
  never read, and the socket is no longer kept open until Node's request timeout.
- A later listener error on a bridge scope is logged (`listener_error`) instead
  of an unhandled `error` event.
- Stored error messages are redacted before they are written or truncated; the
  redaction also covers env-style names (`MISTRAL_API_KEY=…`) and quoted JSON
  credential values. A pre-existing log file is tightened before its first write.

- A mid-session change of the Pi tool set (e.g. an extension swapping Pi's tool list,
  issue #40) is recorded as a content-free `provider-tool-set-changed` warning in
  `errors-<pid>.jsonl` (ADR-0027). The rebuild itself came with ADR-0023; regression
  tests now cover a swap between turns and with a parked tool batch.
- Provider mode: a Pi assistant message now carries the usage of the last
  model call instead of Vibe's cumulative per-session counters. One Vibe
  prompt spans many Pi turns, so the old numbers grew by a full context per
  tool call (198k, 243k, 287k, ... while the real context stayed at 38-53k of
  400k); Pi auto-compacted every 2-5 tool calls (186 compactions over 707
  messages in one session), the history diverged and the bridge rebuilt the
  session each time, which made long sessions unusable. `input` now excludes
  the cached tokens that `promptTokens` includes. A step larger than the
  reported context window writes one content-free `usage-implausible`
  warning.
- Provider mode: the rebuild prompt now opens with a tool hint
  (`PROVIDER_TOOL_GUIDANCE`). Vibe's own `bash`, `edit`, `write_file` and
  process builtins stay visible to the model but are gated off, so models
  tried them first and every call failed (450 denied `bash` calls in the
  owner's logs); work that needs a shell or edits, such as building this
  extension, stalled. The hint says these tools are switched off, names the
  `pi__` tools to use instead and the `pi__read` fallback for `read_file`
  outside the working directory.
- MCP bridge debug log and error answer no longer echo untruncated
  client-supplied text: a tool name is cut to 100 characters in the log and
  in the "unknown tool" answer, and `unauthorized` / `authorized` events log
  only the request path (bounded, no query string) instead of the raw URL.
- A bridge log file that already exists (for example created `0644` by an
  older version under the same pid-based name) is tightened to `0600` the
  first time the bridge appends to it; a failing chmod is ignored.
- The request target in the bridge debug log is parsed instead of cut: an
  absolute-form target (`http://user:pw@host/path?x`) no longer leaks its
  userinfo or host, only the bounded path is logged. A registered Pi tool
  name in accepted-call events is cut to 100 characters like the other
  client-controlled names.
- The error class shown to the user and written to the error record is
  bounded and sanitised: only the leading identifier of `error.name`
  (a letter, `_` or `$`, then letters, digits, `_` or `$`; at most 40
  characters), `Error` otherwise.
- The server name used to match Vibe's tool display names is normalised like
  Vibe does it: every character outside `[A-Za-z0-9_$]` becomes `_` (was
  `[^A-Za-z0-9_-]`, which kept hyphens that Vibe replaces).
- A provider debug logger of a discarded bridge is dropped: a resource
  creation made stale by a session reset no longer leaves its logger set, and
  `openSession()` / dispose clear it.
- A Pi session reset (`openSession()`) or dispose that overlaps the lazy
  creation of the bridge and process pool no longer dereferences a missing
  bridge or installs a stale pool: the stale creation closes the bridge it
  made and fails with a protocol error, and the next turn starts fresh.
- An MCP request body over 4 MiB is still answered `413` without buffering,
  but a client that keeps sending afterwards is cut off after a one-second
  grace instead of being drained until Node's request timeout.
- A crash of the provider's turn loop no longer shows the raw error text to
  the user: the message names only the error class (content-free,
  ADR-0013).
- Debug log files (`mcp-bridge-<pid>.jsonl`, `vibe-acp-*.jsonl`) and
  `errors-<pid>.jsonl` are created with mode `0600`, and a log directory the
  bridge creates with `0700` (they can hold full prompts and tool I/O).
  Directories that already exist keep their mode.
- Provider mode closes the idle default-scope listener right after the
  bridge starts: that scope is never handed to Vibe (only its name feeds the
  tool allowlist), so one loopback port less stays open per provider
  (ADR-0018 decision 5 unchanged).
- Provider-mode ACP sessions get unique MCP server names (`<server>_<n>`):
  Vibe keeps MCP auth state per name, so a second session with the same
  name made the first session's tool calls fail silently (ADR-0019).
- Provider mode scopes the bridge MCP server per ACP session: each
  `session/new` announces its own bearer token, tool list and batch
  handler, so a tool-less auxiliary call in another session can no
  longer clobber a live session's tools. The spawn-time
  `VIBE_MCP_SERVERS` entry is removed — Vibe's env layer would
  override the per-session `mcpServers` entries whole (ADR-0018).
  Review fixes: closed scopes answer parked tool calls with the
  parked message, overlapping rebuilds on one session key serialize
  so no session or scope is orphaned, a prompt that cannot start
  closes its session scope, `openScope` rejects on a closed bridge,
  and the `provider-no-tools` anomaly is downgraded to `warning`.

- A timer config value (`toolPreTimeoutMs`, `abortWatchdogMs`,
  `discoveryTimeoutMs`, `startupDiscoveryTimeoutMs`, `processIdleTimeoutMs`,
  `modelRefreshIntervalMs`) above Node's 32-bit timer limit (2147483647 ms) is
  now a config error instead of overflowing to 1 ms and turning every call or
  the refresh loop into a hot loop.
- Config errors for an out-of-range number now show the offending value in the
  message instead of `[object Object]`-style junk; positives also require a
  finite value.
- `VIBE_ENABLED_TOOLS` globs are built from Vibe's normalized server name
  (`[^A-Za-z0-9_$]` → `_`, vibe 3.1.4), matching the name Vibe publishes for
  `pi__` tools; the family name is normalized the same way;
  a non-default `providerName` (for example `pi.bridge`) no longer produces a
  glob that matches nothing and policy-denies every Pi tool without a
  permission request.

- A timer config value (`toolPreTimeoutMs`, `abortWatchdogMs`,
  `discoveryTimeoutMs`, `startupDiscoveryTimeoutMs`, `processIdleTimeoutMs`,
  `modelRefreshIntervalMs`) above Node's 32-bit timer limit (2147483647 ms) is
  now a config error instead of overflowing to 1 ms and turning every call or
  the refresh loop into a hot loop.
- Config errors for an out-of-range number now show the offending value in the
  message instead of `[object Object]`-style junk; positives also require a
  finite value.
- `VIBE_ENABLED_TOOLS` globs are built from Vibe's normalized server name
  (`[^A-Za-z0-9-]` → `_`), matching the name Vibe publishes for `pi__` tools;
  a non-default `providerName` (for example `pi.bridge`) no longer produces a
  glob that matches nothing and policy-denies every Pi tool without a
  permission request.
- A failed `vibe-acp` spawn (`ENOENT`, `EACCES`) is now a clean startup
  rejection instead of an uncaught child `'error'` that could take the Pi host
  down; once the process is running, the same handler marks it dead so pending
  requests fail through the exit path (AGENTS.md §15).
- `VibeProcessPool.dispose()` aborts and awaits in-flight starts: a child stuck
  in `initialize` has no pool entry yet, so it used to outlive the pool.
- `session/cancel` arms its watchdog before sending the notification. A
  rejecting `session/cancel` on a live child now fails the turn and kills the
  child (the `aborted` path) instead of leaving the prompt hung; abort handlers
  that swallow the rejection can no longer strand a turn.
- Tool-call metadata is dropped on the call's terminal `tool_call_update`
  (a long-lived session retained every id and `rawInput` until it closed), and
  the exit information recorded by `terminate()` / `killNow()` is the child's
  real exit, so error text reports the actual code/signal instead of
  `code null, signal none`.
- `ask_vibe` no longer reports the requested mode as `vibeModeId` when the
  session advertised no modes and nothing was set; it reports the session's
  current mode (`modes.currentModeId`) or `unknown`.
- Command output is sanitized on both channels: terminal escape and control
  characters from config values, model names and discovery errors are
  neutralized, and `Bearer` values are redacted before printing.
- The doctor report includes the startup-discovery timeout and the model-refresh
  interval, and a failed discovery now carries its remediation hint even when
  older models remain registered.
- A refresh aborted by session shutdown is reported as a shutdown warning, not
  as a discovery failure, and `lastDiscovery` is not overwritten by that abort.
- A background discovery failure now reaches the session UI: `ModelCatalog` gets
  the extension's error sink (ADR-0013), which shows it through `ctx.ui.notify`.
- A discovery result is published to Pi before the catalog commits it, so a
  throwing publication (`registerProvider`) is retried on the next discovery
  instead of leaving Pi with a list the catalog believes it published.

- Diagnostic output and the recorded discovery error also redact `token=`,
  `api_key:`, `password=` and `sk-…` style credentials, not only Bearer
  tokens. The discovery error is redacted when it is stored, not only when shown.
- The doctor says "not run" instead of "still running" when a provider-name
  collision left no catalog.

- Provider-mode `usage.totalTokens` is the context reading (`usage_update.used`,
  or `_meta.lastTurnTotalTokens` on Vibe 3.2.0+) instead of the counter change, so
  Pi's compaction and footer follow the real context (ADR-0026, from PR #28).
  `input + cacheRead` is capped at the reading, and a prompt without a
  `usage_update` reports the last reading. Without any reading the previous
  per-step value stays.

### Added

- `/mistral-bridge.doctor` renders one sanitized diagnostic report inside Pi:
  provider name, `vibe-acp` command, which config files exist, the effective
  timeouts and `ask_vibe`/debug state, the registered models with their Vibe
  aliases, the last discovery outcome and a remediation hint (no token, prompt
  or transcript content). `/mistral-bridge.models [refresh]` lists the models,
  and `refresh` forces a new discovery. Both explain a provider-name collision
  instead of printing an empty list, and write to `ui.notify` in TUI/RPC mode
  and to stdout when there is no UI.
- `ModelCatalog.lastDiscovery` records the outcome of the most recent discovery
  (initial or background refresh) for the doctor.
- New error category `provider-no-tools`: a turn that arrives with
  an empty Pi tool list in a session that had tools is recorded
  content-free as a warning in the error log (no UI notification)
  (ADR-0013).

### Security

- The project config file (`.pi/mistral-bridge.json`) can no longer set
  security-sensitive keys: `vibeAcpPath` (spawned as a program),
  `providerAllowedReadPaths` (widens provider-mode file reads),
  `askVibe.autoApprove` (auto-approves Vibe permission requests) and `debug`
  (persists full prompts and tool I/O under the home directory) are
  honoured only from the global config file. A sensitive key in the project
  file is ignored and recorded as a warning in the error log only (new
  category `config-project-key-ignored`, not shown in the UI), naming the
  key and the project file path, never the value. The message puts the key
  first so the 200-character log limit cannot cut it off (ADR-0020,
  ADR-0021). Users who set `debug` per project must move it to the global
  file.

### Dependencies

- Bundled `@agentclientprotocol/sdk` 2.9.1 -> 2.12.1 (minor line; the
  changes concern MCP-over-ACP and the HTTP transport, neither of which the
  bridge uses). Covered by the unit suite and the build; the paid integration
  run against `vibe-acp` 3.2.1 was made with SDK 2.9.1.
- Dev tooling only: eslint 10 and `@eslint/js` 10 (`readConfigFile` now
  attaches the `JSON.parse` error as `cause`), minimatch 11.0.10 override
  (GHSA-3924-r96c-gp9w, dev tree only), vitest, vite, rolldown and prettier
  patch/minor updates.

### Security notes

- The `callId` in the bridge debug log is a plain SHA-256 over turn, tool
  name and tool arguments. It is **not a secret**: for low-entropy arguments
  a guess can be confirmed offline. Hashing is unchanged; the debug log is
  owner-only (see above) and documented as sensitive.

## 0.2.0 - 2026-12-04

### Added

- Provider mode can read files through a path-scoped allowlist. Vibe's
  `read_file` builtin is answered `allow_once` when every reported location
  lies under an allowed prefix and none under the fixed deny list; every
  other request keeps today's rejection (ADR-0014). Config key
  `providerAllowedReadPaths` takes absolute or `~`-relative paths; the default
  is `<piAgentDir>/skills` and `<piAgentDir>/npm`, and `[]` disables the
  exception. AskVibe mode and model discovery are unchanged.
- Error log file `~/.pi/agent/logs/mistral-bridge/errors-<pid>.jsonl`,
  always written regardless of `debug`: one JSON line per bridge error or
  warning with a fixed category and a sanitised message, no content
  (ADR-0013).
- Bridge errors are shown in Pi's UI via `ctx.ui.notify` (level `error`, at
  most once per category per minute) when a UI is present.

### Security

- The provider read allowlist matches normalised paths: `..` and `.` segments
  are resolved before the comparison, and non-absolute locations are rejected
  (ADR-0015). The fixed deny list also covers `<piAgentDir>/models.json` and an
  inherited `VIBE_HOME` when it is set. Known limits, documented in the README:
  symlinks are not resolved, Unicode-normalization variants (NFC/NFD, which
  APFS treats as the same name) are not folded by the deny comparison, and
  allowed prefixes are compared case-sensitively.
- The provider read allowlist applies only to Vibe's `read_file` builtin: a
  read-kind tool call with a missing or different tool name is rejected
  (ADR-0016).
- Denied-prefix matching of the provider read allowlist is case-insensitive
  and ignores trailing slashes on prefixes (ADR-0017); a relative `VIBE_HOME`
  is not denied.

### Changed

- Anomalies and warnings no longer go to stderr; they go to the error log
  (and errors to Pi's UI). Discovery, refresh and turn failures report the
  error class name, not the error text; permission anomalies no longer
  include the Vibe-supplied title; unknown config keys are reported without
  the file path.

## 0.1.4 - 2026-11-28

### Added

- Provider mode reports a Vibe rate limit to Pi through the `onResponse`
  stream option: status `429` with empty headers, once per failed attempt and
  before the terminal error event. No `retry-after` is sent because Vibe gives
  no reset time. The error text is unchanged; a throwing, rejecting or hanging
  callback never changes the stream's outcome, and an abort during the report
  wait still ends the turn as `aborted`.
- Quota errors are classified by Vibe's ACP error code `-31001` first, so
  rewording of the rate-limit message no longer hides them; the text match
  stays as the fallback.

### Changed

- Provider mode enables Vibe's read-only `read_file` builtin
  (`VIBE_ENABLED_TOOLS` is now `["<server>_pi__*", "read_file"]`), so a
  model's file reads no longer fail with `tool_denied` and cost a wasted
  step. Shell, writes, edits and processes stay denied; a read Vibe flags for
  approval is still rejected with a logged anomaly, and the reads do not
  appear as Pi tool calls (ADR-0011).

### Fixed

- Debug logs are written to per-process files: `mcp-bridge-<pid>.jsonl`,
  `model-discovery-<pid>.jsonl` and `vibe-acp-<alias>-<pid>-<n>.jsonl`.
  Several Pi processes used to append to the same files, so their lines
  interleaved and JSON-RPC ids and turn counters collided. Old shared files
  are left alone.
- Provider mode no longer drops MCP tool calls that Vibe issues in a later
  wave while the first batch of the same step is still with Pi. Such a call
  used to be reported as `MCP batch of N call(s) with no running ACP prompt
  — dropped`, stalled the turn for ~55 s and ended as a "Pi tool did not
  finish" error for a tool Pi never saw. It is now emitted as the next tool
  batch right after Pi's results for the first batch are delivered; a call
  the bridge already timed out is skipped. With more than one parked prompt
  the call cannot be attributed and is still dropped.
- A response that continues the rebuild transcript as plain text (fabricated
  `--- past tool call pi__<name> ---` / `--- past tool result pi__<name> ---`
  markers with no real tool call) is now recognised as a dead turn: the
  bridge sends its one corrective prompt (ADR-0010) and, if it happens
  again, ends the turn as an error instead of stopping silently with
  fabricated tool output. Seen after compactions on a large model. A
  tool-less answer that quotes such a marker at the start of a line costs one
  corrective turn (ADR-0012).
## 0.1.3 - 2026-11-27

### Fixed

- Rebuild transcripts (ADR-0003) now render past tool calls and tool results
  as delimited, non-imitable records (`--- past tool call pi__<name> ---` …)
  instead of `[tool pi__…]` lines, and `HISTORY_PREAMBLE` describes the new
  record format. After compaction or rebuild turns the model had imitated the
  old line shape as plain text instead of making a real tool call, and the
  session silently died.
- Security hardening of the rebuild log: untrusted content (user text, tool
  results, assistant text and thinking, tool-call identifiers and arguments)
  can no longer forge history records or `[user]` / `[assistant]` headers.
  Line-initial delimiter and header shapes are quoted, including variants
  with Unicode whitespace, any Unicode format character (`Cf`: zero-width
  characters, bidi marks and isolates, soft hyphen, BOM) or invisible filler in
  front, and U+2028 / U+2029 line separators; truncation cuts on a safe
  boundary, keeps surrogate pairs whole, honours the `maxChars` bound and no
  longer hangs on a non-finite `maxChars` (NaN falls back to the default).
- An abort that lands during the corrective retry or while a prompt settles
  now ends the turn as aborted; the settled ACP usage is recorded on dead
  turns.
- An aborted turn that ended through a cancelled prompt or the abort watchdog
  is no longer re-ended by provider disposal, which had overwritten the
  delivered message's `errorMessage`.

### Added

- Dead-turn recovery (ADR-0010): a response that contains tool-call-shaped
  text and no real tool call gets exactly one corrective prompt in the same
  ACP session. If that response is dead again, the turn ends with
  `stopReason: error` and a text block starting with the stable prefix
  `mistral-bridge:`, and the session is rebuilt on the next turn.

## 0.1.2 - 2026-11-25

### Fixed

- Rebuild prompts (ADR-0003) now carry a history preamble (`HISTORY_PREAMBLE`
  in `src/transcript.ts`) between the system prompt and the rendered
  transcript, so the model reads the transcript as a read-only log instead of
  imitating the `[tool pi__…]` / `[tool result …]` lines as text. Found in a
  real E2E run (P6 of the multi-step suite): after an abort-triggered rebuild
  the model answered a tool request with the literal text
  `[tool ask_vibe {…}]` instead of making a real tool call.

## 0.1.1 - 2026-11-25

### Changed

- License changed from MIT to **Apache-2.0** (0.1.0 on npm remains MIT).
- npm package is published under the scoped name `@anierbeck/pi-mistral-bridge`
  (the account cannot create unscoped names); install with
  `pi install npm:@anierbeck/pi-mistral-bridge`. GitHub repository name unchanged.
- `publishConfig.access` is now pinned to `public` in package.json (scoped
  packages default to restricted/private, which fails with E402 without it).
- Releases are published by GitHub Actions (`.github/workflows/publish.yml`,
  npm Trusted Publishing via OIDC with provenance) on `release: published` or
  `workflow_dispatch` with a tag ref.

### Fixed

- `prepublishOnly` script contained an unescaped apostrophe that broke
  `sh -c` parsing on every publish attempt.
- The commit-range secret scan no longer flags the public npm scope
  `@anierbeck/` (explicit publication choice); a bare lowercase handle is
  still rejected.
- Publish job runs on Node 24 (npm 11): npm Trusted Publishing (OIDC)
  needs npm >= 11.5.1; on Node 22 (npm 10) the token exchange never
  happened and the registry answered the unauthenticated PUT with 404.

## 0.1.0 - 2026-11-24

### Added

- **Start of development:** repository scaffold for task T1 of
  `docs/plans/2026-11-24-implementation.md` — `package.json` with the pi
  manifest and the spike's dependency set, strict `tsconfig.json`,
  eslint/prettier/vitest toolchain with coverage config, esbuild bundle to
  `dist/index.js`, pre-push secret scanning (`scripts/secret-scan.ts`,
  `scripts/forbidden-patterns.ts`, `.githooks/pre-push`), GitHub Actions CI
  (`test`, `secret-scan`), MIT LICENSE.
- **T1 — Scaffold:** pi package manifest, strict TypeScript config,
  eslint/prettier/vitest toolchain with coverage floors, esbuild bundle to
  `dist/index.js`, pre-push secret scanning (`scripts/secret-scan.ts`,
  `scripts/forbidden-patterns.ts`, `.githooks/pre-push`), GitHub Actions CI
  (`test`, `secret-scan`), MIT LICENSE.
- **T2 — Configuration:** `mistral-bridge.json` (global `~/.pi/agent/`,
  project `.pi/`) with defaults and validation, plus `src/vibe-protocol.ts`
  pinning every `VIBE_*` environment variable and Vibe-specific ACP
  extension surface the bridge uses.
- **T3 — ACP client:** per-model `vibe-acp` process pool with idle reaper,
  ndjson stdio ACP client (initialize / session new / prompt / cancel),
  permission-request bridge, abort handling, redacted debug log; unit-tested
  against an in-process fake ACP agent.
- **T4 — MCP bridge:** loopback-only HTTP MCP server (random port, per-session
  bearer token) exposing the Pi session's tools under the `pi__` prefix, with
  park/resume, short batching window, deterministic request-id
  de-duplication and a 55 s pre-emptive tool timeout; unit-tested with a real
  MCP client on loopback.
- **T5 — Provider mode:** Pi provider registration and the `streamSimple` turn
  flow (tool-result continuation / delta / rebuild), usage reporting, abort
  watchdog, stable quota-error prefix; unit-tested against the fake ACP agent.
- **T6 — AskVibe mode:** the `ask_vibe` tool (params `question` and `mode`)
  delegating to a fresh ephemeral Vibe session with mode validation and
  fallback, permission requests bridged to Pi's UI (rejected without a UI),
  changed-files summary in the result.
- **T7 — Model discovery:** the model list is read from `vibe-acp`'s `model`
  config option (never hardcoded), cached by API id, refreshed in the
  background with provider re-registration on change, capabilities enriched
  from Vibe usage updates and Pi's own registry.
- **T8 — Documentation:** README (install, both modes, configuration
  reference, security notes, troubleshooting), this changelog.
- **Acknowledgments:** the README gained an Acknowledgments section crediting
  pi-claude-bridge (https://github.com/elidickinson/pi-claude-bridge, npm:
  pi-claude-bridge) by Eli Dickinson as the inspiration for the
  bridge-provider pattern.

### Fixed

- **Startup race:** the extension factory is now async and awaits the first
  model discovery — bounded by the new `startupDiscoveryTimeoutMs` config key
  (default 10000 ms) — so on a fast discovery the `mistral-bridge` models are
  registered before Pi's first render. `pi -p`, `--list-models` and
  `--model mistral-bridge/<id>` issued right after Pi start no longer silently
  fall back to Pi's builtin `mistral` HTTP provider. On timeout a quiet
  warning is logged and startup continues; the discovery itself keeps running
  in the background. Red-first tested against the in-process fake ACP agent
  (red output: 6 failing tests before the fix).

### Changed

- **Docs / gallery metadata:** the README gained a prominent "What this is —
  and what it is not" section (a Pi extension driving your own installed
  `vibe-acp` over ACP — Pi owns the loop and tools; it is not an API-key
  client, not a Vibe credential store, not a Vibe patch, and not a Vibe CLI
  replacement; usage bills against the Vibe allowance because Mistral
  accepts Mistral harnesses via ACP with third-party tools), an explicit
  warning to always address bridge models as `mistral-bridge/<apiModelId>`
  (`mistral/<id>` resolves to Pi's builtin HTTP provider, not the bridge), an
  Install section and an honest limitations section (models appear after the
  first discovery; provider-mode 60 s per-turn budget with 55 s pre-timeout;
  `plan` mode gone on `vibe-acp` >= 3.0). `package.json` gained `repository`
  and `homepage`; `PI.md` was deleted and removed from `files` — pi.dev
  renders the package README and has no PI.md special file (verified against
  https://pi.dev/packages/pi-claude-bridge).
- **Default provider name:** the Pi provider the bridge registers is now
  named `mistral-bridge` by default (was `mistral-vibe`); models are addressed
  as `mistral-bridge/<apiModelId>`. The `providerName` config key is unchanged
  and still overrides the default (ADR-0009, proposed).
