# Plan Skill — Example Payloads and Output Templates

> Sub-file of the plan skill, moved unchanged from `SKILL.md` (#887). The rules stay in `SKILL.md`; this file holds the literal shapes. Read the one section `SKILL.md` names, when it names it. "Item 2 above" in the dispatch example means item 2 of `SKILL.md` § 3.1.

## § 3.1 Research dispatch example

Example dispatch:

```
Agent({ subagent_type: "Explore", description: "Research market context for [topic]",
  prompt: "Search online for [topic]. Report findings with pros/cons for each option." })
Agent({ subagent_type: "Explore", description: "Analyze baseline templates",   // private branch only: dispatch when plan-baseline-path is configured, else skip (see item 2 above)
  prompt: "Read the configured baseline at $BASELINE_PATH/templates/. List available archetypes, their README descriptions, and key features." })
Agent({ subagent_type: "Explore", description: "Analyze repo context",
  prompt: "Explore current repo for [relevant patterns]. Report affected files and existing conventions." })
```

## § 3.2 Question payload example

Example payload:

```
AskUserQuestion({ questions: [
  { question: "Which project archetype fits best?", header: "Archetype", options: [
    { label: "nextjs-saas (Recommended)", description: "Pro: Full SaaS stack with auth, payments. Con: Heavier initial setup." },
    { label: "express-service", description: "Pro: Lightweight API. Con: No frontend." },
    { label: "docker-service", description: "Pro: Maximum flexibility. Con: More manual setup." },
    { label: "Other", description: "Describe your preferred archetype." }
  ], multiSelect: false },
  { question: "Which visibility tier?", header: "Visibility", options: [
    { label: "internal (Recommended)", description: "Pro: GitLab private, team access. Con: No external visibility." },
    { label: "private", description: "Pro: + optional GitHub mirror. Con: Limited collaboration." },
    { label: "public/OSS", description: "Pro: Open source, GitHub public + license. Con: Requires careful secret management." }
  ], multiSelect: false },
  { question: "Who is the target audience?", header: "Audience", options: [
    { label: "Internal team (Recommended)", description: "Pro: Controlled rollout. Con: Limited feedback pool." },
    { label: "B2B customers", description: "Pro: Revenue potential. Con: Higher quality bar." },
    { label: "Public/developers", description: "Pro: Community contributions. Con: Support burden." },
    { label: "Other", description: "Describe your target audience." }
  ], multiSelect: false }
]})
```

## § 6.5 Final report template

```
## Plan Complete

### Document
- [PRD/Retro] saved to: [path]
- Review status: [approved / accepted with notes]

### Issues Created
| # | Title | Priority | Labels | Blocks |
|---|-------|----------|--------|--------|
| <IID> | <title> | <priority> | <labels> | <blocked issues> |

### Dependencies
[Dependency graph as text: #1 → #2 → #4, #1 → #3, #5 (independent)]

### Next Steps
- [Contextual recommendations based on mode]
```

## § 6.6 Epic backlink steps

1. Add or update a status line near the top of the document body (e.g. next to `**Status:**`) with `**Epic:** #<IID>`.
2. Save the document to the same path used in § 4.3 / § 5.5.1.
3. Commit:
   ```bash
   git add <doc-path>
   git commit -m "docs(prd): link {project-or-feature-name} PRD to Epic #<IID>"
   ```
