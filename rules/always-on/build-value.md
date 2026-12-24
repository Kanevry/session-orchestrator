<!-- source: session-orchestrator plugin (canonical: rules/always-on/build-value.md) -->
# Build Value Over Build Volume (Always-on)

Build the smallest thing that makes the requirement hold. This rule governs code, `test-value.md` governs tests.

## BV-001: The Ladder (before writing any code)

Climb this **after** you understand the problem, never instead of understanding it, and before you write. Stop at the first rung that holds, and build only that:

1. **Does this need to exist at all?** A speculative need is not a need. Skip it and say so in one line — that line is the deliverable, not a gap. Usual offenders: an interface, protocol or abstract base with exactly one implementation; a factory, registry or builder for exactly one product; a config key, flag or option for a value that has never changed and has no requester; empty modules, stub handlers and `TODO` branches "for later".
2. **Is it already in this codebase?** Grep before you write, then reuse the helper, util, or pattern you find. The grep-evidence discipline is `parallel-sessions.md` § PSA-006.
3. **Does the stdlib do it?** The standard library covers more than habit suggests.
4. **Does a native platform or harness feature cover it?** A hook event, a first-party primitive, a `git` porcelain command.
5. **Does an already-installed dependency solve it?** Check the manifest first. Never add a NEW dependency for what a few lines can do — new runtime dependencies need explicit instruction.
6. **Can it be one line?**
7. **Only then:** write the minimum code that works.

## BV-002: Never Simplify These Away

Lazy about the solution, never about reading. Four classes of protection are outside the ladder's reach and stay in the diff at full strength — input validation at trust boundaries, error handling that prevents data loss, security controls, accessibility — plus anything the operator explicitly asked for. In a controlled agent benchmark, a structured minimalism rule was 100% safe with consistent output, while a bare seven-word "YAGNI + prefer one-liners" prompt was erratic and the only arm that dropped a security guard: brevity as a bare instruction attacks exactly these. Trace the real call flow before choosing a rung: a small diff in the wrong place is not a small change, it is a second bug.

## BV-003: A Bug Fix Targets the Root Cause, Not the Named Symptom

Before patching, grep every caller of the function you are about to touch. Find the root cause first, then make the minimum fix there: one guard inside the shared function beats one guard per call site. Patching only the path the ticket named leaves every sibling caller broken.

## BV-004: Name the Ceiling on Every Deliberate Simplification

A global lock instead of per-key locking, an O(n²) scan over a list that is small today or a naive heuristic where a parser belongs can all be legitimate choices. What makes them legitimate is a **named ceiling and a revisit trigger**, not the intent to revisit. Write both in an inline comment: *"linear scan — fine under ~500 entries; revisit if the ledger passes that."* If the simplification survives the session, route it to a follow-up issue carrying an explicit revisit trigger.

Adapted from DietrichGebert/ponytail (MIT).

## See Also

test-value.md · verification-before-completion.md · parallel-sessions.md · receiving-review.md
