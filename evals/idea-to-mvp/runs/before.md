# Before: the old way, counted

**This is a count of the skill texts, not a run with a person.** Commit
`973c8ec3556243ec3acf3407348a0bdb7d459ccd`. No model ran. Tokens, minutes and files read
were not measured.

Start: empty folder after `git init`, no baseline, no remote. Paths are relative to
`skills/`. IDs such as `F1` point to the answer sheet; `D` means "take your recommendation".

## Result

| | calculator-site | login-app | cli-tool |
|---|---|---|---|
| Setup gate | 1 | 2 | 1 |
| `/plan new` | 16 | 16 | 15 |
| **Route B, `/plan new` directly (used for the verdict)** | **17** | **18** | **16** |
| `/brainstorm` before it, at least / at most | 5 / 7 | 5 / 7 | 5 / 7 |
| **Route A, `/brainstorm`, then `/plan new`** | **22 to 24** | **23 to 25** | **21 to 23** |
| Approvals until the PRD, route B / A | 1 / 2 | 1 / 2 | 1 / 2 |
| Dead ends on the whole way, route B / A | 1 / 2 | 1 / 2 | 1 / 2 |
| Aborts without a baseline | 0 | 0 | 0 |
| Aborts with an own baseline | 1 (assumed) | 1 (measured) | 1 (assumed) |

The numbers are lower bounds. `/plan` may add up to two more rounds of 5 questions when
answers stay open (`plan/SKILL.md:147`, `:165`, `:169`): up to 10 more in every column.
Each topic counts as 1, because the text does not fix the wording that could make it 2.

## Setup gate, before anything else

`brainstorm/SKILL.md:47` and `plan/SKILL.md:59` both start with it. In an empty folder it
is closed (`_shared/bootstrap-gate.md:45`) and runs bootstrap.

| Question | Where | calculator-site | login-app | cli-tool |
|---|---|---|---|---|
| Which tier? | `bootstrap/SKILL.md:142` | D ("small" gives fast, `bootstrap/intensity-heuristic.md:21`) | D ("app" gives standard, `:22`) | D ("tool" gives standard, `:22`) |
| Which stack? | `bootstrap/SKILL.md:174` | not asked for fast (`bootstrap/intensity-heuristic.md:55`) | D (no stack signal, so confidence is low, `:73`) | not asked ("command-line" gives node-minimal, `:71`) |

## `/brainstorm`, route A only

| Question | Where in `brainstorm/SKILL.md` | calculator-site | login-app | cli-tool |
|---|---|---|---|---|
| What is still unclear? | `:65` | D | D | D |
| Round: who triggers it, what do they see? | `:94` | F1, F3 | F1, F3 | F1, F5 |
| Round: which data? | `:95` | N1, N2 | F3, F5 | F3, F5 |
| Round: success criteria | `:98` | F7 | F9 | F7 |
| Which approach? | `:145` | F4 | F4, F6 | F4 |
| *At most:* round on integration | `:96` | N2 | N2 | D |
| *At most:* round on risk | `:97` | D | U1 | N1 |

At least 3, at most 5 rounds (`:82`). The text leaves open which three; the table picks
the likely ones. The number does not depend on that. The hand-off (`:248`) is an approval.

## `/plan new`

By its own account 16 questions in 3 rounds (`plan/mode-new.md:31`). Without a baseline two
things differ: the design style is skipped, and the remote takes up to two questions.

| Question | Where in `plan/mode-new.md` | calculator-site | login-app | cli-tool |
|---|---|---|---|---|
| Archetype | `:80` | F4, against the default | D | F4, against the default |
| Visibility | `:81` | F5 | F8 | F6 |
| Target audience | `:82` | F1 | F1 | F1 |
| Form of user stories | `:83` | D | D | D |
| Core problem | `:84` | "Problem" line | "Problem" line | "Problem" line |
| Which host? | `:85` | F5 | F8 | F6, "No remote yet" |
| Which group or owner? | `:85` | F5 | F8 | not asked |
| Tech stack | `:120` | F4 | D | F4 |
| Design style | `:121` | skipped | skipped | skipped |
| Integrations | `:122` | N2, N3 | F4 | D |
| Performance | `:123` | D | D | D, U1 |
| Security | `:124` | N2 | F4, F7 | N1 |
| MVP scope (time budget) | `:147` | F2 | F2 | F2 |
| Success criteria | `:148` | F7 | F9 | F7 |
| Risks | `:149` | D, U1 | D, U1 | D, N1 |
| After launch | `:150` | D | D | D |
| Other repositories it depends on | `:151` | none | none | none |
| **Sum** | | **16** | **16** | **15** |

Then one approval of the PRD (`plan/SKILL.md:284`). If the reviewer still objects after
three rounds, there is one more (`plan/SKILL.md:255`).

No question asks what is **not** wanted. The PRD has an out-of-scope list
(`plan/prd-full-template.md:60`), but the `N` rows surface only when another question
happens to touch them.

## After the PRD

| Step | Where | Count |
|---|---|---|
| Create the issues? | `plan/SKILL.md:389` | 1 approval |
| Which source for the plan? | `write-executable-plan/SKILL.md:47` | 0 when the PRD path is typed, else 1 question |
| Placeholders left? | `write-executable-plan/SKILL.md:165` | 0, or 1 question on a hit |
| How to execute? | `write-executable-plan/SKILL.md:204` | 1 approval |

Commands typed: route B 2, route A 3, plus changing into the new repository.

## Dead ends

1. **Setup is demanded twice (routes A and B).** `/plan new` makes a second folder and
   scaffolds it by one section of the bootstrap text (`plan/mode-new.md:178`). That section
   runs steps S1 to S6 (`bootstrap/public-fallback.md:350`). The lock file is written in the
   separate Step 6 (`bootstrap/standard-template.md:804`), which is not named there. Taken
   literally, the gate is closed again in the new repository
   (`_shared/bootstrap-gate.md:52`), and `/write-executable-plan` runs bootstrap once more,
   with 1 or 2 questions. An attentive agent may write the lock anyway.
2. **`/brainstorm` leads to the wrong place (route A).** It sends new projects to
   `/plan new` (`brainstorm/SKILL.md:41`), but its hand-off offers only `/plan feature`
   (`:251`, `:265`), which studies a codebase that does not exist yet
   (`plan/mode-feature.md:16`). `/plan` in turn sends unclear ideas to `/brainstorm`
   (`plan/SKILL.md:83`).

## Abort with an own baseline

`/plan new` pipes five answers into `setup-project.sh`: type, style, name, group, yes
(`plan/mode-new.md:203`). For a web app the script asks seven, with language and time
budget in between. The answers slip, the input runs out, exit 1. This was measured by
replaying the order in which the script reads, not by a full run. Only the web app type was
measured; for the other two the abort is assumed. It happens after the PRD, so the
question counts stand. The verdict uses the route without a baseline.

## Also seen, not counted

- The gate scaffolds cli-tool as Node before anyone asks about the language; the user
  wants Python. That folder is then left behind, because `/plan new` makes a new one.
- Asked twice: the stack (login-app: gate and `plan/mode-new.md:80`); on route A also the
  first user, success and technology.
- `/brainstorm` calls `/write-executable-plan` "not yet released" (`brainstorm/SKILL.md:252`).
  It exists.
