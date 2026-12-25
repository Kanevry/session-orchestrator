# Recipe: Give Agents API Keys Without Showing Them

> **Applies to:** anyone who runs Claude Code, Codex or Cursor on their own machine and keeps API keys in `.env` files
> **Checked:** December 2026. Route 2 was run with invented values, route 1 comes from the vendor's documentation.

## The problem, the fix, the limit

**Problem.** An agent needs keys to run your tests, deploys or queries. If it reads `.env` to get them, the values land in the conversation. The conversation is stored on disk and read again later.

**Fix.** The agent starts the program through a **start command**. The start command fetches the values from your password manager or an encrypted file and hands them to that one program. The agent works with the names of the keys and does not need the values.

**Limit.** This prevents accidents. It does not lock anyone out: the agent chooses the program, and a program can print its environment. Use keys with few rights and an expiry date.

## Pick a start command

| You have | Start command | Hides values a program prints? |
|---|---|---|
| 1Password | `op run --env-file=agents.env -- <command>` | yes, by default |
| nothing yet, or you want a file in the repository | `sops exec-env agents.env '<command>'` | no |

Both are set up below. [fnox](https://fnox.jdx.dev/) puts one command, `fnox exec -- <command>`, in front of several stores, including age files, 1Password and Bitwarden (from its documentation, not tried here).

## Route 1: 1Password

From the [vendor documentation](https://www.1password.dev/cli/reference/commands/run/), not tried here.

1. Install the `op` command line tool and sign in. Create a vault only for the agents' keys, here `agent-keys`, so that a mistake reaches only those.
2. Write `agents.env` in your repository. Each line points to `op://<vault>/<item>/<field>`, so the file holds no secret:

   ```bash
   AGENT_SECRETS_PROBE=ok
   EXAMPLE_API_KEY=op://agent-keys/example/api-key
   ```

3. Run programs with `op run --env-file=agents.env -- npm test`.

## Route 2: an encrypted file with sops and age

You need [sops](https://getsops.io/) and [age](https://age-encryption.org/), on macOS `brew install sops age`.

1. **Create two keys**, one for this machine and one for recovery. Each command prints a public key that starts with `age1`. Note both:

   ```bash
   mkdir -p ~/.config/sops/age && chmod 700 ~/.config/sops/age
   age-keygen -o ~/.config/sops/age/keys.txt
   age-keygen -o ~/recovery.txt
   ```

2. **Tell sops where the machine key is.** Run this line now and add it to your shell profile, on macOS `~/.zshrc`:

   ```bash
   export SOPS_AGE_KEY_FILE="$HOME/.config/sops/age/keys.txt"
   ```

3. **Name both public keys** in `.sops.yaml` at the root of your repository:

   ```yaml
   creation_rules:
     - path_regex: agents\.env$
       age: <public key of this machine>,<public recovery key>  # replace both
   ```

4. **Move the recovery key off this machine.** Print `~/recovery.txt` or store it offline, then delete the file. Do this before you store the first real value: without one of the two keys, the values are gone.
5. **Enter the values yourself**, in your own terminal and not through the agent. `sops edit agents.env` opens the editor from `$EDITOR` and encrypts the file when you save. Replace the sample content. Write no quotes around values and no `export`, sops keeps both as they are:

   ```bash
   AGENT_SECRETS_PROBE=ok
   EXAMPLE_API_KEY=your-key
   ```

6. **Run programs** with `sops exec-env agents.env 'npm test'`. The command is one string in single quotes, because in double quotes your own shell fills in `$NAME` too early. Put anything longer into a script.

Before you commit `.sops.yaml` and `agents.env`, run `sops filestatus agents.env`: it must say `"encrypted":true`. Then the values are encrypted and the names are readable. Never create or change the file with a plain editor. Remove the same keys from your old `.env`.

## Tell the agent

Put the start command into your **own** instructions: `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md` or the user rules in Cursor. The example is for route 2, for route 1 write `op run --env-file=agents.env -- <command>`. Do not take this instruction from a repository: a repository you cloned could then decide which program runs with your keys. For the same reason, use it only in repositories you trust: with 1Password, their `agents.env` decides which of your items are loaded.

```markdown
In a repository with an `agents.env`, start programs that need API keys from its root
with `sops exec-env agents.env '<command>'`.
Never print, decrypt or read the values or the key file. If a key is missing, tell me its name.
```

## Check that it works

This prints `connected` and no value. For route 1, not tried here, replace `sops exec-env agents.env` with `op run --env-file=agents.env -- sh -c`:

```bash
sops exec-env agents.env 'test "$AGENT_SECRETS_PROBE" = ok && echo connected'
```

What we measured for route 2 with an invented key:

| Question | Result |
|---|---|
| Does the program get the value? | yes, and it replaces an inherited variable of the same name |
| Does the exit code come through? | yes, `exit 7` ends with 7 |
| Does the start command itself show the value, in the output or in the process list (`ps`)? | no |
| Can a program show it anyway? | **yes**: `sops exec-env agents.env 'env'` prints the value |
| Can other programs of the same user see it? | **yes**: `ps -E` on macOS shows the environment of many running programs, for example node |

## What this does not do

- It does not stop an agent that asks: `sops decrypt` and `op read` print values, and whoever reads `keys.txt` can open every value in every committed version. The instruction above is a request, not a lock.
- Hiding values in the output works only where the tool offers it. Text that was changed, for example base64, can get past it. Session Orchestrator warns about key patterns in command output, [with limits](../../SECURITY.md#credential-safety).
- It is no backup. Keep the recovery key and the original source of every key.
- A self-hosted server such as Vaultwarden is an option only once its backup and a test restore work.

`/security agent-setup` shows what steers your agent, for example keys in permission lists.

## If a value was shown

1. Revoke the key at the provider and create a new one, at once. Do not clean up first. If `keys.txt` was shown, do this for every key in the file, then delete `keys.txt` and `agents.env` and set up route 2 again, with the new public keys in `.sops.yaml`.
2. Store the new value and run the check again.
3. Then find out how it got out, and give the new key fewer rights.

This project is not affiliated with 1Password, Bitwarden, Vaultwarden, fnox, sops or age. For help with those tools, use their documentation.
