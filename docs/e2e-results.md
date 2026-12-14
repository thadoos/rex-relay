# End-to-end results - 2026-12-14

Claude Code 2.1.346, Rex 1.0.1, relay on Haiku, run in a Rex session `relay-e2e` (since removed).

| # | Test | Result |
|---|------|--------|
| 1 | Relay tools limited | Pass. Relay lists exactly the 6 relay tools + SendMessage + ListAgents; has no Bash. Checked by the relay's own tool list, not a tooling dump. |
| 2 | Unregistered repo refused | Pass. "blog" request opened no tab and changed nothing. |
| 3 | Verbatim instruction | Pass in unit tests (argv) and spike (quotes, `$(...)`, `--x`). Live: relay forwards the instruction but drops routing words such as "In the editor repo:". |
| 4 | Full round trip | Pass. start -> tab `latex-editor` -> worker reply `[latex-editor] PONG - current branch: main` -> follow-up -> reply -> stop closed tab. |
| 5 | Second worker named repo-2 | Pass. "separately" started `latex-editor-2`. |
| 6 | Worker waiting on permission prompt | Not run live: needs a human to leave a prompt open. Unit-tested (`sessions` shows "waiting for your approval - open tab <w>"). |
| 7 | logs/stop refuse non-workers | Pass. Stop on `me` refused. |
| 8 | add_repo confirm pop-up | Pass for cancel: dialog showed "Register repo scratch at /private/tmp?", Esc registered nothing. Accept path unit-tested; live accept left to the user. |
| 9 | Routing to existing worker | Pass. Follow-up went to `latex-editor`, not a new worker. |
| - | Second relay refused | Pass. `relay` exits 1 while `me` runs. |
| - | Relay restart adopts workers | Pass. New relay messaged the surviving worker and showed `[latex-editor] RESTARTED`. |
| - | Relay outside Rex | Not run live; unit-tested, and `ensureSession` checked live in Task 4. |

Findings:
- Claude Code redraws its screen, so a tab's capture holds only the current screen, not history. `logs` shows what is on screen now.
- Running the relay from an untrusted folder shows the trust dialog. The launcher runs from `~/.claude/relay`, which the user trusts once.
- The user's UserPromptSubmit hook fails in every session (missing `hookEventName`). Unrelated to the relay.
