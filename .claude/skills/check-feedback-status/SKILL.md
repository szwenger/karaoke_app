---
name: check-feedback-status
description: Use when asked to check which docs/feedback.md items are open/done, "what's left", "what's next", or before picking next work item from feedback backlog. Scans feedback.md's self-tracked status markers and reports open vs done sections.
---

# Check feedback.md status

`docs/feedback.md` tracks its own status inline: a resolved item gets a
`> **Implemented (...)**` or `> **Fixed (...)**` blockquote right after its
heading. No such marker under a `###`/`####` heading means the item is still
open (proposal only, never built).

## Steps

1. List every `###`/`####` heading:
   `grep -n '^###' docs/feedback.md`
2. List every status marker:
   `grep -n '^> \*\*\(Implemented\|Fixed\|Confirmed\|Both remaining\|Partially implemented\)' docs/feedback.md`
3. For each heading, check whether an Implemented/Fixed marker appears in its
   section (before the next heading). "Partially implemented" / "Confirmed
   ... not implemented yet" sections count as still-open remainder — read the
   actual text, don't just pattern-match the word "Implemented".
4. Also grep `git status`/`git diff --stat` — work matching a feedback item
   may already be done in the working tree but not committed. Say so
   explicitly, don't call it "open" or "done" without checking.
5. Report as a flat list: open items first (grouped by section number), then
   a short note on anything uncommitted.

Don't re-derive design/implementation details already in the doc — just
report status. If something in code looks done but has no matching doc
marker (e.g. a feature landed under a different section), flag it as
"done but undocumented" rather than silently treating the doc as ground
truth.
