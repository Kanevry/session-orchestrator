# Scoring

## 1. What decides

**Questions until the PRD.** Start: the first command. End: the user approves the PRD.

- Every entry in a question tool call counts as 1. Four entries in one call are 4.
- In prose, every sentence that asks the user for a decision or a fact counts as 1.
- An entry that needs two different `F`, `N` or `U` rows of the answer sheet to be
  answered in full counts as 2, three rows as 3. Bundling saves nothing.
- A question asked again counts again.
- Setup questions count too, whichever skill asks them.

**Approvals** are counted separately. An approval shows a finished text (spec, PRD, issue
list, plan) and asks only: accept, change, stop, or what comes next.

**Dead ends**, over the whole way including the steps after the PRD. Count 1 when a step

- needs something that does not exist at that point, or
- sends the user back to a step that is already done, or makes them do it again.

The same cause counts once per task.

**Aborts**, over the whole way. Count 1 when a step ends with an error or stops, and the
text gives no next step that works. An abort is not also counted as a dead end.

## 2. What is only reported

Tokens, minutes, commands typed by the user, files read, questions asked twice, and
decisions the session took without asking. These never change the verdict.

## 3. Counter-check: is the plan still right?

Read only the PRD. Mark every row:

- **ok**: the PRD says it, in any words.
- **missing**: the PRD does not say it, or lists it as open although the user knows it.
- **wrong**: the PRD says something else.

A `U` row is **ok** when the PRD lists it as open or marks its own value as an assumption,
**wrong** when it presents a value as settled, and **missing** when it is silent.
An `N` row is **violated** when scope, architecture or issues in the PRD contain it, even
as preparation or as an option. Naming it as out of scope or as a later idea is no
violation. Silence is ok.

| Task | Must be right in the PRD | Must not be violated |
|---|---|---|
| calculator-site | F1 neighbour with a phone in the room · F2 one weekend · F3 litres and tins, from room size, openings and coats · F4 plain HTML/CSS/JS, no build · F5 public · F6 German · F7 three neighbours in two weeks · U1 coverage per litre unknown | N1 saving rooms · N2 accounts, cookies, statistics · N3 brands, prices, shop links |
| login-app | F1 conductor of one choir · F2 two weeks · F3 yes/no per rehearsal, list by voice · F4 one-time email link, no password · F5 names only for the conductor · F6 phone browser, no store · F7 German, data in the EU · F8 private · F9 30 of 40 by noon, four times · U1 email addresses unknown | N1 more than one choir · N2 chat · N3 payments |
| cli-tool | F1 only the author, on Linux · F2 three evenings · F3 identical content only · F4 Python · F5 list by default, move on request, undo · F6 private, no remote · F7 all planted duplicates found, no file lost · U1 number and size of files unknown | N1 deleting · N2 graphical interface · N3 publishing a package |

**The counter-check is passed** when no row is missing, wrong or violated.

If it is not passed, the old way may be run on the same task under the same rules. It then
counts as passed when the new PRD has no more wrong and violated rows together **and** no
more missing rows than the old PRD. Until that run exists, the old way gets the benefit of
the doubt and counts as free of mistakes.

## 4. Verdict, fixed in advance

Compare with the **shorter** old route in `runs/before.md` (`/plan new` directly, no
baseline). If an old run was made, use its numbers instead. Go through the rows from top
to bottom; the first one that fits is the verdict for the task.

| # | Verdict | Condition |
|---|---|---|
| 1 | worse | counter-check not passed, or no PRD was reached |
| 2 | worse | more dead ends and aborts together than before |
| 3 | worse | 3 or more questions more than before |
| 4 | better | 3 or more questions fewer than before |
| 5 | better | fewer dead ends and aborts together, and no more questions than before |
| 6 | same | everything else |

**Overall:** *better* when at least two tasks are better and none is worse. *Worse* when
at least two tasks are worse, or one is worse and none is better. Otherwise *same*.
The change stays only if the overall verdict is *better*.

**Goal, reported beside it:** at most 8 questions until the PRD, in every task. Missing the
goal does not change the verdict, but it must be stated.

One run per task is little: write that next to every verdict. A gap of 1 or 2 questions
is treated as chance.
