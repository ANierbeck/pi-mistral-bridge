# 0028 — AskVibe: an explicit "Allow always" is a grant for the Pi session

## Status

Accepted (2026-12-22, owner decision; proposed 2026-12-08). Refines ADR-0004
(permission bridge); ADR-0006 (never answer a persisting option to Vibe) is
unchanged.

## Context

ADR-0004 shows Vibe's permission options verbatim, including "Allow always".
The implementation answered every persisting pick with `allow_once` and wrote an
anomaly. Each `ask_vibe` call also runs on a fresh session. The result: a user
who explicitly chose "Allow always" was asked for the same tool again on the next
call. The bridge did something other than what the user chose, and said nothing.

Answering Vibe with `allow_always*` is not an option: Vibe writes such a grant
into its own configuration (`agent.py:934-952`, ADR-0006), which the bridge must
not cause (AGENTS.md §14).

## Decision

- A persisting option the user **picks in Pi's dialog** is answered to Vibe as
  `allow_once`, and the bridge **remembers the tool** (Vibe's `tool_name`) as
  allowed for the current Pi session.
- Later requests for that tool, **with a UI**, are answered `allow_once` without
  a dialog. Other tools still ask.
- The grant lives in memory only. It ends at `session_start` (new Pi session) and
  at `session_shutdown`. Nothing is written to Vibe's config or to disk.
- The dialog labels persisting options "<name> (this Pi session)", so the label
  says what it does.
- A grant is never used without a UI (print mode, subagents): headless requests
  stay rejected unless `askVibe.autoApprove` is set (ADR-0004).
- Without a string tool name no grant is stored; the pick then applies to that one
  request. A request that offers no `allow_once` is cancelled with a warning.
- The "downgraded" anomaly for an explicit pick is gone: an explicit choice is not
  an anomaly.

## Consequences

- The user is asked once per tool and Pi session, as "always" suggests.
- A grant covers the tool, not one argument set, like Vibe's own "always". The
  dialog shows the command or diff at the time of the pick.
- The scope is one Pi session, narrower than Vibe's "always" and far narrower than
  its permanent option. A user who wants permanence sets it in Vibe's own config.
- The provider mode is unaffected (ADR-0006: bridge tools only).
