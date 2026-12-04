# Improvement cycle (every two weeks)

One cycle = one GitHub issue from the **Improvement cycle** template, closed when its checklist is done.
Small, repeatable, measurable: each cycle ships 1–3 improvements and leaves notes for the next one.

## 1. Collect (≈30 min, can run unattended in the cloud)
- `npm outdated` and `npm audit`; read release notes of anything with a new major/minor (esbuild, typescript, elkjs, @vscode/vsce).
  `@types/vscode` follows `engines.vscode`: bump only together, on purpose.
- Atlassian changelogs since the last cycle: Jira Cloud platform REST, Jira Software (Agile) REST, Data Center release notes.
  Anything touching endpoints in `src/jira/client.ts` becomes an issue labelled `jira-api`.
- Open issues and `TODO.md`: close what is done, relabel what is stale.

## 2. Observe (≈15 min, local: needs this machine)
- Output → **Jira Graph** log (level *Debug* via “Developer: Set Log Level…”), or the files under
  `~/Library/Application Support/Code/logs/<latest>/window*/exthost/local.jira-graph/`.
  Look for: failing/slow Jira routes, 429s, sync failures in a row, cache misses/unusable snapshots, commands never used.
- Cache health: size and age of `…/Code/User/globalStorage/local.jira-graph/graph-cache/`.
- Paste the short summary (counts only, no issue content) into the cycle issue.

## 3. Decide (≈15 min)
- Rank candidates by value / effort; pick 1–3. Everything else stays an issue with `cycle:next` or no label.
- Each picked item has acceptance criteria in its issue before work starts.

## 4. Ship
- One branch + PR per item; `npm run typecheck && npm test && npm run package` green.
- Update `README.md` / `TODO.md` when behaviour changes.

## 5. Retro (5 min)
- In the cycle issue: what shipped, what slipped and why, one change to this process (edit this file).

## Running a cycle
Run it by hand every two weeks: open a Claude Code session in this repo and paste the prompt below.
It covers steps 1 and 3; do step 2 (local logs) yourself, then pick from the proposals.

```text
Run the collect-and-decide half of the two-weekly improvement cycle for the VS Code extension in this repo (hike-dev/jira-graph-extension). Process: docs/improvement-cycle.md. Issue template: .github/ISSUE_TEMPLATE/improvement-cycle.md.

1. Find the previous open or closed issue titled "Improvement cycle …"; its date is the "since" date (default: 14 days ago).
2. Collect:
   - `npm ci`, then `npm outdated` and `npm audit`. For every package with a new minor or major, read its release notes and say whether upgrading looks safe. `@types/vscode` follows `engines.vscode`: flag it, never propose bumping it alone.
   - Atlassian changelogs since the "since" date: Jira Cloud platform REST (developer.atlassian.com/cloud/jira/platform/changelog), Jira Software Cloud (Agile) REST, Jira Data Center release notes. Compare against every endpoint in src/jira/client.ts. Cite a URL for every deprecation or change.
   - Triage open issues and TODO.md: list issues that look done, stale or duplicated (comment only, do not close).
3. Decide (draft): propose 1–3 picks ranked by value/effort, each with acceptance criteria and links to the existing issues.
4. Open one issue titled "Improvement cycle YYYY-MM-DD" (today's date), label `cycle`, body following the template: fill sections 1 and 3, and leave section 2 (Observe, local logs) with a note that it needs the maintainer's machine.

Rules: read-only on code. Do not commit, push, open PRs or merge. Do not close or edit existing issues; comments are fine. If a step fails (network, rate limit), record that in the issue instead of guessing.
```
