# Coding review workflow

Use after code implementation and verification, before handing changes to the user.
The original coding session owns fixes and workflow progression; the independent
Codex reviewer produces findings only. All coding clients use the same CLI entrypoint.

## Run, fix, and recheck

1. Update requirement decisions, acceptance criteria, and design as needed. Save
   verification commands and results in the requirement's documents.
2. Read the explicit `wt-id` from the workspace's `AGENTS.md`. Run
   `easy-flow review <wt-id> --json`. Use `--base <ref>` for a specific comparison
   baseline or `--model <model>` for a specific model when needed.
3. Wait for completion without editing the reviewed workspace. For long-running
   execution, keep the task ID and use the current client's background-result tools
   to follow the same invocation through to its final result.
4. Read the file returned as `reportPath`. Exit code 0 and `ok=true` mean a report
   was obtained, not that no defects exist. On failure, inspect `error`, the report,
   and `logPath`. Correct execution conditions before retrying in the same bound
   reviewer session. If no valid report is available, label the review unverified.
5. Verify each finding against the agreed scope. Make the smallest appropriate fix
   and run relevant checks. Append a disposition for each finding to the latest
   round's `### Dispositions` section in `docs/review/review.md`: finding ID, change
   location, commands, and results.
   Preserve original findings. Explain rejected findings with evidence; ask the user
   about unresolved behavior, contract, or scope decisions.
6. For high- or medium-severity findings, provide an executable reproducer: a test,
   script, or preview procedure. Code-path inspection alone is unverified. Run the
   same reproducer first during recheck.
7. Confirm that the user has explicitly authorized this recheck. If authorization
   is pending, report the fixes and verification results, ask for confirmation, and
   wait. Once authorized, run
   `easy-flow review <wt-id> --recheck <absolute-path-to-docs/review/review.md> --json`.
   Wait and read the new round. It inherits the original baseline and reads earlier
   findings and dispositions for that workspace while resuming the requirement's reviewer session.
   A legacy numbered report is still accepted.
8. Continue fixing and verifying unresolved blocker/high findings. Follow step 7
   for each recheck. If the same issue remains open for two consecutive rounds,
   add an executable reproducer or seek a user decision before repeating unchanged
   work. Start a fresh review round without `--recheck` when the user adds a new
   review focus.
9. Record remaining findings and unverified items in the latest round's
   `### Dispositions` section. Hand over the report path, verification results, and
   decisions needed from the user. Then set the requirement to `Review`.

Keep the requirement in Implementation during automated review and fixes. For
multiple changed code workspaces, obtain a report for each; record each `wt-id`.
Their rounds append to the requirement's single `docs/review/review.md`, sharing its
incrementing round sequence.

## Reviewer identity

Each requirement has one reviewer session persisted in the database. All ordinary
reviews, model and baseline changes, retries, and rechecks reuse it across the
requirement's workspaces. On upgrade, the most recently used reviewer among the
existing bindings becomes the requirement's reviewer. Without a binding, the CLI
looks for the latest reviewer in the requirement's reports. It creates a new
session only when neither a binding nor reviewer history exists. Stop if history
cannot identify the reviewer or the bound session cannot be resumed.

The CLI registers the reviewer under the requirement. Each round sets the working
directory and workspace roots to the worktree passed on the command line, and
records the shared session ID in the report. Open the reviewer from Codex Desktop
history or the requirement's easy-flow session link.

Use the reviewer's configured findings criteria. A separate `self-codereview` skill,
if available to the reviewer, can supply those criteria; the caller needs only the
easy-flow review CLI and the resulting report.

## Reports and execution details

Reports and diagnostic logs live in the requirement's `docs/review/review.md`. Each
round appends a `## Round NN · Review|Recheck · <wt-id>` section with its conclusion,
execution log, and `### Dispositions` section. Every attempt preserves a round,
including failures, which return a nonzero exit code. Legacy numbered reports remain
readable; new rounds no longer create them.
Use report findings as the repair handoff; tool output in the execution log is
diagnostic evidence.

The default baseline is the merge base of the main checkout's HEAD and workspace
HEAD. Review includes commits since that baseline, staged and unstaged changes,
and untracked files. `--base` selects an explicit baseline and cannot be combined
with `--recheck`.

Only one review invocation may run per requirement. A lock records its PID; verify
process state before addressing a stale lock. Do not launch duplicate invocations
merely because the first exceeds a tool's wait window.

For Chengxiaobang, where supported, start `Shell` with `run_in_background=true`,
retain the task ID, and use `TaskOutput`. In Claude Desktop or other clients, follow
the available tool definitions for background execution and result retrieval.
