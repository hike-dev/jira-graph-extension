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

## Automation
- The cloud half (step 1, plus drafting step 3 candidates as a comment) can run as a scheduled Claude Code task
  every other Monday: `/schedule` with the prompt in the issue template.
- The local half (step 2) cannot run in the cloud: it reads this machine's logs. Run it by hand, or with `/loop` in a local session.
