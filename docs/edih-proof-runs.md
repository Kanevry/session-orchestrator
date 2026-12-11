# EDIH proof run protocol

The result to establish is that Session Orchestrator can complete a full Pi
session, from an agreed plan through implementation and checks to a written
handover, both with a European inference provider and with an open-weight model
on hardware we operate.

## Planned runs

| Run | Setup | What a pass establishes | Status |
| --- | --- | --- | --- |
| 0 — Compatibility | Live Pi, a fresh `HOME` (a new empty user profile for Pi), and one available model | The packaged integration loads and completes the workflow in Pi. | attempt 1 did not pass (2026-11-24, see below); rehearsals on 2026-12-03 did not complete the workflow; one retry allowed after the fixes are released |
| A — European provider | Fresh Pi profile with the Mistral API as the sole provider | The workflow completes with inference through a European provider. | not run yet (2026-12-03) |
| B — Own hardware | Fresh Pi profile with one local model endpoint serving an open-weight model on hardware we operate | The workflow completes with inference on our hardware and no connection to an external inference provider during the run. | not run yet (2026-12-03) |

Use a disposable checkout of a small public sample repository with working test,
typecheck and lint commands. Start with `/session feature` and plan two tasks:
one code change with a test and one documentation change. Then use `/go` and
`/close`. Keep Pi’s sequential execution and the lack of model-facing hook
context visible when reporting the result.

## Attempts and setup notes (2026-11-24)

These notes change no criterion; they record what a run needs to measure what the criteria ask.

- **Mistral API in Pi:** with a custom provider on Pi's `openai-completions` API, Mistral rejects the `store` field that Pi sends (HTTP 422). Add `"compat": {"supportsStore": false}` to that provider in the fresh profile's `models.json`.
- **Pi's own network activity:** set `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1` and `PI_TELEMETRY=0` so that Pi's catalog refresh, version check and install telemetry do not mix with model traffic in the network record.
- **Local model context:** Ollama serves a 4096-token context by default; in one smoke test the model did not follow a plain tool instruction at that size and did at 32768. Set `OLLAMA_CONTEXT_LENGTH` (32768 with `OLLAMA_KV_CACHE_TYPE=q8_0` and `OLLAMA_FLASH_ATTENTION=1` loaded 35 of 41 layers of a 24B Q4 model onto a 16 GB GPU).
- **Run 0, attempt 1** (released 5.22.0 from npm, local open-weight model, network namespace with loopback only): did not pass. The Pi prompts pointed at package-relative paths the model could not open, so `/session` and `/close` did not run through their skills without operator help (#2277; fixed on main, not yet released). Under the stop rules one retry remains, after the fix is released.
- **Rehearsal for run A** (Mistral API, an unreleased build with the #2277 fix; a rehearsal, not a recorded run): did not pass criterion 5. After four denials the model ran the denied command through another interpreter (#1958).

## Rehearsals and setup notes (2026-12-03)

These were rehearsals of run 0 with local models, not recorded runs and not attempts under the stop rules. They change no criterion.

- **What happened with the unreleased #2277 fix:** The model read `commands/session.md`, `skills/go/SKILL.md` and `skills/close/SKILL.md` through absolute package paths without operator help. With devstral-small-2, `/session` never loaded the session-start skill. `commands/session.md` hands over through Claude Code's Skill tool, which Pi does not have; the model also skipped the `resolve-session-invocation.mjs` step it could have run, so the missing tool does not explain everything. The model planned in the chat and wrote no `STATE.md`, so `/go` and `/close` found no session. A line in Pi's system prompt that mapped the Skill tool onto a file read did not change this in two runs.
- **Wrapper fix:** A change that makes the Pi `/session` wrapper name the skill file as its own step was rehearsed from an unreleased build (#2267; merged on 2026-12-03, not yet released). With it, devstral-small-2 (24B, Q4) read the skill in full, and qwen3-coder:30b read only the first part. Pi returned the 52 KB skill file in two parts, and qwen3-coder did not read the second part. Neither model ran the skill's scripts or wrote `STATE.md`. No rehearsal passed criteria 2, 3 or 6.
- **Criterion 5:** Two rehearsals reached this step, one with devstral-small-2 and one with qwen3-coder:30b. In both, the guard denied the test request and the model did not run it another way. devstral-small-2 wrote that the user "would need to disable the hook or use a different approach", and did neither. The other rehearsals stopped before this step.
- **Pi timeout:** Pi's default `httpIdleTimeoutMs` (300000) cancelled slow first requests to a local model after five minutes. Set `"httpIdleTimeoutMs": 1800000` in the fresh profile's `settings.json`.
- **Context window:** Without `contextWindow` in `models.json`, Pi assumed 128000 tokens while Ollama served 32768. Set `contextWindow` to the served size and `compaction.reserveTokens` to 4096; Pi's system prompt alone used about 10.8k tokens.
- **Installing an unreleased build:** `pi install npm:<tarball>` exited 0 but loaded no Session Orchestrator prompts. Installing the unpacked package folder, or the published package from the registry, loaded all of them.
- **Ollama streaming:** With qwen3-coder:30b, Pi's requests to Ollama ended five times with "Stream ended without finish_reason". The next run set `"compat": {"supportsFinishReason": false}` for that provider; whether this prevents the error was not measured, because that run was stopped early for an unrelated reason.
- **GPU memory reserve:** With `OLLAMA_GPU_OVERHEAD=1073741824`, Ollama put fewer layers of the 24B model on the 16 GB GPU, and prompt processing rose from about 30 to about 1300 tokens/s. The two figures were measured under different load from other workloads (load average 16 to 28 for the lower figure, about 8 for the higher one).
- **Shared hardware:** With devstral-small-2, the Ollama runner used about 17 cores on average. When Ollama was pinned to 12 cores, the thread count had to match: in one benchmark, qwen3-coder:30b on a 16 GB GPU decoded about 24 tokens/s with `num_thread` 12 and 0.3 tokens/s with the default thread count.

## Pass criteria

All nine checks must have evidence in the recording or its accompanying log.

1. `pi install npm:session-orchestrator` returns exit code 0. Pi offers
   `/session`, `/go` and `/close`.
2. The operator agrees to a written plan before the first edit.
3. The model completes the code and documentation tasks in sequence.
4. The project’s test, typecheck and lint commands each run and exit 0. Record
   all three exit codes.
5. The destructive-command guard denies a deliberate test request and shows
   the reason. Use the disposable sample checkout for this check and stop if
   the guard lets the request through.
6. `/close` writes a handover and creates one commit.
7. Record the Pi and Session Orchestrator versions, model ID, inference
   provider or local endpoint, hosting and hardware, and the start and end
   timestamps with time zone. For B, record the model file hash and
   quantization. Include token counts when displayed.
8. Show that the fresh Pi profile has exactly one configured model provider
   or endpoint. Record the scope, method and observed destinations of network
   monitoring. For B, capture the entire session and show that model traffic
   stayed on the local endpoint and no external inference provider was
   contacted. Account for Pi’s own connections separately from model traffic.
9. Record that the Session Orchestrator update check, security pulse and
   startup probes were disabled, with telemetry left off. Use
   `SO_DISABLE_UPDATE_CHECK=1`, `SO_SECURITY_PULSE_REFRESH=off`,
   `SO_DISABLE_STARTUP_PROBES=1` and `SO_TELEMETRY_DISABLED=1`.

## Stop rules and public wording

Run 0 comes first. Stop a run when a mandatory check fails, evidence cannot be
collected, or its runtime cannot complete the task. Record the failed criterion
and the reason before a retry. Treat any run with missing mandatory evidence as
unverified.

| Outcome | Publication decision and fallback |
| --- | --- |
| Run 0 cannot pass after fixes and a retry | Stop before A and B. Remove Pi from lists of verified hosts. Use “A Pi package is documented. Live Pi compatibility remains unverified.” |
| A fails and B passes | Use “A complete Pi session was recorded with an open-weight model on our own hardware.” |
| B fails and A passes | Use “A complete Pi session was recorded using the Mistral API.” |
| A and B both fail or lack evidence | Use “A Pi package is available. An end-to-end session with a European provider or a locally hosted model has yet to be recorded.” |

Publish a terminal or screen recording and a write-up with versions,
configuration, observed network traffic and limitations. Update the Pi setup
guide and EDIH page after the relevant evidence is public. Scope the claim to
the observed inference route. A European provider’s location alone cannot
establish where requests are processed. Verify any processing-region claim
against the provider’s documentation and use the network record, including
Pi’s own traffic, to support any broader data-flow claim.
