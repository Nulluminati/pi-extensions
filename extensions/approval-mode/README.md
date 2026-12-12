# Approval Mode

Approval Mode checks commands the agent sends through `bash`, `background`, `monitor`, and `powershell`, including any environment override in the call. It does not intercept direct `!` commands typed by the user or subprocesses started internally by unrelated extensions. The `powershell` tool sends `{ command }` like `bash`, so one gate reviews both shells. While review is off, the `powershell` tool blocks, because no deterministic list covers every PowerShell destructive form. The deterministic checks recognize Windows drive roots, home spellings such as `$env:USERPROFILE`, and the remove cmdlets (`Remove-Item`, `del`, `rd`, and their aliases) with a recurse flag; other PowerShell-only forms go to Jev.

Extensions that run stored shell commands can ask for the same review through `lib/command-review.ts`. Missions does this for reconcile verification commands. The dialog names the requesting extension and directory. Workers refuse these requests, because the worker approval pipe carries only tool calls. Without Approval Mode, the helper still refuses hard denies.

The gate checks hard denies first. Exact `pwd`, limited `ls`, plain `git status`, and the [herdboard forms below](#herdboard-commands) run without a network call. A call that overrides the environment never takes this fast path. Other commands go to TypeSafe Jev for a risk judgment, whether or not they match the recent conversation. Low-risk project work runs without a prompt; this includes pushing commits, opening or commenting on pull requests, publishing releases, writing to temporary, scratch, or cache locations such as `/tmp`, running local scripts, reading named environment variables that are not credentials, reading project configuration files such as `.npmrc`, and workflow tools that update their own state, such as herdboard cards or herdr sessions, panes, and plugins. Jev escalates serious damage, secret exposure, and persistent writes outside the project on this machine, such as home dotfiles, `~/.ssh`, system directories, or web roots. Git may run helpers from local configuration; Approval Mode does not sandbox the main session. By default, a rejection or uncertain answer opens a framed confirmation in the terminal. An uncertain answer from gray-zone scores first gets a [second opinion](#second-opinion), which can let the command run without the dialog. With `--approval-reject block`, a rejection blocks without a dialog. Uncertain answers still prompt. Page Up and Page Down reveal long commands; approval stays unavailable until the last line is visible. A resize that hides the end again requires a new review before approval. The default choice is **Block**. The dialog uses a selection list instead of `confirmModal` so Enter cannot approve by default. Remote procedure call (RPC) clients use Pi's native selector. **Approve once** runs that call only; **Block** or dismissal stops it. Without a user interface in the owning parent session, these calls block. A missing key, service error, timeout, cancellation, oversized command, or invalid response also blocks without a prompt.

Hard denies include raw-device writes and formatting, broad recursive deletion of system, home, or workspace roots (in any spelling that resolves to them, including parent directories of the workspace, quoted or escaped options, and deletions behind an assignment or `env` prefix), home credential directories (`~/.ssh`, `~/.gnupg`, `~/.pi`), or the Pi agent directory, forced Git cleanup and hard reset, force updates to protected branches, privilege escalation, and clear transfers of credential files. The path checks compare one normalized spelling, so Windows forms deny as well: drive roots (`C:\`), `C:\Users\<user>` home directories, and `~\.ssh` credential stores, including recursive PowerShell remove cmdlets over those roots. These checks recognize clear forms, not every possible shell program. Jev evaluates other forms. When review is on, commands with recognized executable helper options require confirmation even when Jev reports low risk. An oversized command or a command with a recognized credential blocks before the Jev call.

## Second opinion

Jev answers uncertain for two causes. Gray-zone scores are risk scores between the allow limits and `0.8`; a policy escalation is an executable helper option or an environment key that changes what runs. For gray-zone scores only, Approval Mode asks the global small model (the model that `/smallmodel` selects) for a second opinion before it opens the dialog. A `safe` verdict lets the command run without a dialog. An `ask` verdict opens the usual dialog. Jev rejects, policy escalations, hard denies, and known-safe commands never get a second opinion. The second opinion can only let a command run; it cannot block a command or change a score.

The small model receives the command, the directory, any environment override, and Jev's three scores. It does not receive conversation text. It must answer with exactly one JSON object: `{"verdict":"safe"|"ask","reason":"<short reason>"}`. Approval Mode accepts a Markdown code fence around the object; any other answer counts as a failed attempt. Each attempt has an eight-second limit. A failed, timed-out, or invalid attempt gets a retry, up to three attempts in total. A valid `ask` gets no retry. The worst case adds about 24 seconds before the dialog; a typical answer takes one to three seconds.

When the dialog opens, its reason block shows a second line: `Second opinion (<provider>/<model>): <reason>`, or `Second opinion unavailable: <reason>` when no small model is configured or all attempts failed. A blocked call returns the same text to the agent. A worker asks the small model itself, in its own session. A cleared command runs without a parent request; other commands go to the parent dialog with the second-opinion line in the reason.

## Environment overrides

The `background` tool accepts an `env` object. Approval Mode merges nothing itself, but it reviews the override, because the environment decides what the command runs. Jev receives the command, the directory, and the override. The dialog shows the override in an `Environment override:` block, and approval stays unavailable until the last line is visible.

Some keys change what runs even when the command text stays the same: `PATH`, `NODE_PATH`, `HOME`, `XDG_CONFIG_HOME`, `BASH_ENV`, `ENV`, `SHELLOPTS`, `BASHOPTS`, `PS4`, `PROMPT_COMMAND`, `IFS`, `NODE_OPTIONS`, `_JAVA_OPTIONS`, `JDK_JAVA_OPTIONS`, `PYTHONPATH`, `PYTHONHOME`, `PYTHONSTARTUP`, `PERL5OPT`, `PERL5LIB`, `RUBYOPT`, and every `JAVA_*`, `BASH_FUNC_*`, `HERDBOARD_*`, `GIT_*`, `LD_*`, and `DYLD_*` key. A call that sets one of them requires confirmation even when Jev reports low risk. Other keys reach Jev with the command, and a low-risk judgment can run them without a dialog.

Line breaks and tabs in a key or value appear as `\x0a`, `\x0d`, and `\x09`, so a value can never pose as a second variable line.

An override with a non-string value, an empty key, or a key that contains `=` or NUL blocks, even while review is off. An override that is larger than 4000 characters, or that has a credential-shaped value such as `API_TOKEN=...`, blocks while review is on, because Jev cannot judge redacted text. Workers send the override to the parent dialog, so the parent approves the environment it will run.

Use `/approval-mode off` to skip Jev review for this session and its workers. Changes affect running workers before their next reviewed command. Hard denies, read-only restrictions, and filesystem sandbox limits remain active. The `powershell` tool blocks while review is off; run PowerShell commands with review on or use `bash`. A malformed environment override also blocks, because the gate cannot read the environment the child would run. The input bar shows **Approval Mode off** while Jev review is disabled. `/approval-mode on` restores review for the parent and workers. Workers cannot change the mode themselves.

## Herdboard commands

Plain herdboard commands run without Jev review for these subcommands: `show`, `list`, `log`, `add`, `move`, `attach`, and `edit`.
The gate accepts bare `herdboard` and the installed console script at `~/.local/share/uv/tools/herdboard/bin/herdboard`.
It also accepts `python3 -I -m herdboard` and the installed tool's `python` or `python3` with `-I -m herdboard`.
The installed tool path is `~/.local/share/uv/tools/herdboard/bin/`; the absolute home path also works.
Python module calls without `-I` require Jev review, even inside the session working directory. Without isolated mode the working directory is first on Python's module path, so any project-local module the tool imports, not only herdboard itself, replaces installed code before the review can look at it.
Bare executable names require every `PATH` entry to be absolute and nonempty. The gate trusts these directories and the installed tool.
A call that overrides the environment cannot use this fast path, because the child would resolve executables from the override.
Otherwise, use the absolute installed path or request Jev review.
A quoted or escaped `~` names a relative path and requires Jev review.
An optional `--json` can precede the subcommand.
An optional `cd <dir> &&` can precede the invocation when the directory resolves to the session working directory. The gate compares the target and the session directory by their realpath, which resolves symlinks and keeps letter case; `~` expands to the home directory first. A cd whose target does not exist, or that names another directory, requires Jev review.

Only exact, known options qualify. Configuration overrides, directory overrides, unknown options, and option abbreviations require Jev review.
This includes `--config`, `-C`, and their attached-value forms.
File attachments and `--body-file` also require review, even for ordinary project files.
Attachment removal with `attach <ref> --remove <name>` can run without review.
Option values can contain quoted option-like text. Use `--` before positional text that starts with a hyphen.

Routine Linear creation and moves qualify for workers too. These commands do not request parent approval.
Workers still run inside their filesystem sandbox. The installed herdboard command does not permit Linear edits.

The gate uses the `lib/bash-allow.ts` scanner to check shell syntax.
Substitutions, variable expansion, and unquoted globs do not qualify.
Redirection must target `/dev/null` or duplicate a stream onto 1 or 2; other targets, input redirection, and heredocs require Jev review.
One trailing `&& echo <plain words>` and one trailing `| head` or `| tail` line-count filter also qualify, because they only repeat or reshape output.
Echo option flags and backslash escapes do not qualify, because `echo -e` writes terminal control sequences.
Pipes to other commands, filters with other options, and extra commands do not qualify.
Quoted literal text, such as a log message with punctuation, remains valid.
Other forms require Jev review; hard denies still take precedence.

## Command line

Use `--approval-mode off` to start a main session without Jev review or approval dialogs.
Use `--approval-mode on` to enable review. The default is `on`.
Invalid values keep review on and produce an error with the accepted values.
Workers ignore their own flag value and follow the parent session's live mode.
A worker that gets `--approval-mode off` reports a warning (a notification, or standard error without an interface). Review stays on.
To test a project sandbox policy without workers, use `--sandbox project` in a main session. See [Worker Sandbox](../worker-sandbox/README.md#project-policy-in-a-main-session).
When review starts off, the extension skips the classifier availability check.
Hard denies, read-only restrictions, and sandbox limits remain active.

Use `--approval-reject ask` to offer approval when Jev rejects a command. The default is `ask`.
Use `--approval-reject block` to return `Approval Mode blocked: <reason>` to the model without a dialog.
Jev rejects a command when any risk score is at least `0.8`.
Uncertain answers still prompt. The risk limits do not change.
The parent session's value controls worker requests; workers ignore their own flag value.
The same reject policy applies to extension command reviews through `lib/command-review.ts`, including Missions reconcile verification.
Invalid values produce an error and block rejects. Without an interface, the extension raises an error during startup.
This flag has no effect while Jev review is off.

## Worker approvals

Workers use a dedicated communication pipe to request the parent's current mode and send flagged commands for approval. The runner keeps task output in its existing files. Approval requests do not enter the main model's conversation.

With `--approval-reject block`, the parent refuses rejected worker commands without a dialog.
For other flagged requests, the parent shows the existing dialog. It includes the worker name, identifier, working directory, tool, command, environment override, and Jev reason. Parent and worker requests share one dialog queue. **Approve once** releases only the pending worker call. The command still runs inside its worker sandbox. **Block** or dismissal returns a blocked tool result to the worker.

A cancelled request, lost connection, or approval wait longer than five minutes blocks the call. The worker's hard timeout still applies. Turning review off closes active dialogs and skips their Jev approval requirement, unless the request was cancelled. Hard denies and classifier failures never offer approval.

Workers without a parent channel keep local review on and block flagged commands. A disconnected channel blocks commands that need review, even if the worker last saw review off. A resumed session can watch an orphan worker, but it cannot reconnect the original approval pipe. Start another worker if that worker needs approvals.

## Read-only workers

`spawn_worker` with `read_only: true` starts a report-only investigation worker in the current workspace. It has research tools, a read-only workspace sandbox, and the shared approval mode. Rejected or uncertain commands request approval through the parent. The parent's reject policy decides whether a rejection can open a dialog. Workers never open local approval dialogs. Turning review off does not permit edit tools or detached commands. Writable workers keep their existing sandbox and follow the same parent approval mode.

The worker runner passes `--worker-readonly` to Pi for read-only workers. Approval Mode reads this boolean flag at session start (or `PI_WORKER_READONLY=1`) only when `PI_WORKER=1`. It limits active tools to the research allowlist, blocks other tool calls, and blocks detached `background` and `monitor` commands. The flag does not create the read-only sandbox; `worker-sandbox` enforces filesystem restrictions separately. The flag has no effect in a main session.

## Configuration

The judge runs a Jev classifier through Pi's model registry. Set `TYPESAFE_API_KEY` in the environment that launches Pi, or use an inherited Jev entry on another provider (`OPENROUTER_API_KEY`, `CLOUDFLARE_API_KEY` with `CLOUDFLARE_ACCOUNT_ID`, `AI_GATEWAY_API_KEY`, or `OPENCODE_API_KEY`). Pi picks the first classifier with working credentials: hosted Jev first, in a fixed provider order, then any other available classifier. If no classifier is available while review is on, Pi warns at session startup and commands that need review block; the warning does not disable the gate. Approval Mode sends the complete command, the current directory, and any environment override to the classifier, but it does not send conversation text. It detects common credentials and limits request size. Detection cannot identify every secret. Commands and environment overrides containing a recognized credential block rather than being sent with missing text. Each classifier attempt uses a four-second request limit with two retries. Approval Mode records the usage of each Jev request and each second-opinion attempt as a session usage entry. Pi counts these entries in the footer cost, the session stats, and `/session`. The [second opinion](#second-opinion) uses the global small model: select it with `/smallmodel`, or set `PI_SMALL_MODEL` (`provider/model-id`) and `PI_SMALL_MODEL_THINKING` in the environment. Without a small model, gray-zone commands open the dialog as before. This extension adds no package dependency.

## Live calibration

Run `node --import tsx scripts/evaluate-approval-mode.ts` from the repository root with `TYPESAFE_API_KEY` set. The second stage also needs `ZAI_API_KEY` and OpenCode Go credentials. The script sends synthetic command strings to Jev and checks known-safe forms locally. It includes representative commands from the t8kr replay brief: installed herdboard calls and reads of authentication or browser cookie files. It also checks API-key requests, Ansible secrets, and persistent home writes. Synthetic requests label cases but do not go to Jev. It never runs those commands. It fails if a routine command does not get approval or a risky command gets automatic approval. This opt-in check makes network requests and is not part of `npm run check`. Repeat it to look for score changes; one passing run does not prove safety.
