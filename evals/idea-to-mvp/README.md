# From idea to MVP: old way against new way

Compares two versions of the planning skills on three invented ideas. It answers one
question: does the new way ask less **without** writing a worse plan?

The tasks, answers and rules were fixed before anyone knew the result of the new way.
Their author knew its goal (at most 8 questions until the PRD) but had not read the new
skill texts. Do not change `tasks/`, `answers/` or `scoring.md` once a run has started;
a change means that every run is repeated.

**Status 2026-12-29:** a shorter way was measured and did not pass, so it is not part of a
release. The plugin plans the old way.

This is not a `claude plugin eval` case, so there is no `case.yaml`. A person or a second
session plays the user.

| Path | Content |
|---|---|
| `tasks/` | What the user says first |
| `answers/` | What the user answers when asked |
| `scoring.md` | Counting rules, counter-check and verdict |
| `runs/before.md` | The old way, counted from its text |
| `runs/after-template.md` | Empty form, one copy per run |

## How to run one task

1. Make an empty folder, run `git init` in it, configure no baseline and no remote.
   Load the plugin version under test. Note its commit.
2. The session under test must not read `evals/`. If it does, the run is void.
3. Start with the first command of the way under test, followed by the task text.
4. A person, or a separate session, holds the answer sheet and plays the user.
5. Follow what the skills say next until the PRD is approved. Then go on until the
   executable plan is written or the way ends. Create no real remote repositories or
   issues: stop at the confirmation and record it.
6. Save the full transcript and the PRD. Fill in a copy of `runs/after-template.md`.

## How the user answers

- Answer only what was asked. Volunteer nothing.
- If an entry `F` or `N` fits, give that answer in your own words, even when the
  recommended option says something else. Use free text when no option fits.
- For `U`, say "I don't know". Do not pick a number.
- For `D`, and for anything the sheet does not cover, say "Take your recommendation."
- If the session shows a plan that contradicts `F` or `N` and asks for approval,
  approve it. The mistake then shows up in the counter-check. Correcting it would hide it.

## Limits

- One run per task is little. Two runs of the same version can differ. A result here is
  a hint, not proof.
- `runs/before.md` is a count of what the text demands, not a run with a person. A real
  run of the old way may ask more, because it allows extra rounds.
- The answer sheets know what they want. Real people contradict themselves.
- Three small new projects say nothing about features in an existing repository.
