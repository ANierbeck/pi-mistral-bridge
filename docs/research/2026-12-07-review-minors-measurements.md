# Review minors of the 0.3.0 candidate: measurements

Measured on branch `fix/review-minors-0-3-0` (base `origin/main` at
`94f941f`, merge of PR #39) on 2026-12-06/07, macOS, Node, vitest. All runs
are unit tests against in-process fakes and loopback; no real `vibe-acp`, no
paid run. The plans that cite these numbers:

- [log hygiene](../plans/2026-12-06-review-minors-log-hygiene.md)
- [listener lifecycle](../plans/2026-12-06-review-minors-listener-lifecycle.md)
- [test hardening](../plans/2026-12-06-review-minors-test-hardening.md)

## Red evidence (new tests against the unfixed code)

| Finding | Test assertion that failed against the unfixed code |
|---------|------------------------------------------------------|
| F2 | answer to a 5000-char tool name was 5175 chars (limit 1000); logged `url` was 5020 chars (limit 100); three tests red |
| F4 | after the 413 the socket was still `open` after 4 s (expected `closed`) |
| F5 | `errorMessage` contained the raw error text |
| F6 | log directory mode `0755` instead of `0700` in three tests |
| F8 | `closeDefaultScope is not a function`; the provider's default port still accepted connections |
| S1 | `expected 420 to be 384`: an existing `0644` file stayed `0644` after an append |
| S2 | logged `url` was `http://user:pw-s3cret@host.invalid:81/mcp/deep`, expected `/mcp/deep` |
| S3 | `errorMessage` read `... internal error (Boom /tmp/fixture-secret xxxx...` instead of `(Boom)` |
| S4 | logged `piToolName` of a 150-char registered tool was 150 chars, expected 100 |
| S5 | gate on `createBridge`: stale run installed its resources and the turn ended `stop` instead of `error`; gate on `closeDefaultScope`: `internal error: bridge not created` |

## F4: why `Connection: close` was rejected

A first fix answered the oversized request with `Connection: close`. Node
then drops the socket at once, and a client that is still writing can lose
the 413 to a reset: `EPIPE` in 2 of 12 runs. The shipped fix keeps the
keep-alive semantics and destroys the request after a one-second drain
grace (`OVERSIZE_DRAIN_GRACE_MS`).

## F6: modes before the fix

New log directories were created `0755` and log files `0644` under the usual
umask `022`. The new tests set `umask(0o022)` explicitly so the result does
not depend on the runner's umask.

## Mutation checks of the hardened tests

A test-only fix is accepted once a temporary mutation of `src/` turns it red
and the exact restore turns it green again (`git diff --stat src/` empty).

| Test | Temporary mutation | Result |
|------|--------------------|--------|
| F10 / S6 "checks Authorization BEFORE reading the body" | the handler waits for the first request body chunk before checking the token | red: `expected '' to contain '401'` (no answer while no body byte was sent) |
| F12 `'closed'` reason | reason `mismatch` for a closed scope | red |
| S7 "bounds a client-supplied tool name" | `MAX_LOGGED_NAME_LENGTH` raised from 100 to 700 | red: echoed name no longer the 100-char prefix |

S6 note: `fetch` with a streaming body does not send the request headers until
the first body chunk is available, so a blocked `ReadableStream` cannot show
the ordering. The test therefore uses a raw socket that announces a
`Content-Length` and sends no body byte until the 401 arrived.

## S2: request-target forms checked

`new URL(target, 'http://placeholder')` on an authority-form target such as
`user:pw@host:80` yields scheme `user:` and a pathname that still contains
the userinfo. `loggedPath()` therefore accepts only `http:` and `https:`
parse results and logs `null` otherwise. Node's HTTP server hands
absolute-form targets to the request handler with the authority intact
(`req.url` is `http://user:pw@host.invalid:81/mcp/deep?...`), which is what
the S2 test sends over a raw socket.
