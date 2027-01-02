# Temp Dir Extension

Moves the temporary files of Pi to a folder that you choose. On many Linux systems `/tmp` is a tmpfs, so every file there uses RAM. Pi writes its bash logs there, and so do other extensions, builds, and downloads. One large log can fill the memory.

Pi has no setting for its temp folder. This extension reads a folder from a config file and sets `TMPDIR` to it in the Pi process. Pi, the other extensions, and every child process then use that folder.

## Configuration

Without a config file, the extension does nothing. To use it, create `~/.pi/agent/temp-dir.json`:

```json
{
  "path": "~/.cache/agent-tmp"
}
```

The config path resolves through Pi's agent directory (`agentConfigPath`), so it follows `PI_CODING_AGENT_DIR`; `~/.pi/agent` is only the default.

A leading `~` means your home directory. Any other path must be absolute. Restart Pi or run `/reload` after a change. If you delete the config file, restart Pi: `/reload` does not restore the old `TMPDIR`.

To check the result, ask Pi to run `mktemp`, or type `!mktemp`.

### Keep the path short

Some programs put Unix sockets in `TMPDIR`. Linux allows at most 107 bytes for the full path of a socket, and macOS allows 103. A long folder path can make those programs fail with an error such as "File name too long".

## The folder

The extension creates a missing folder, and any missing parents, with mode 0700. It does not change the mode of a folder that exists.

It refuses a path when:

- it is a file or a symlink, even a symlink to a directory
- another user owns it
- its group or other users can write to it (run `chmod go-w` on the folder to correct this)
- Pi cannot write to it

After a refusal or an error in the config file, such as a symlink to a missing file, `TMPDIR` keeps its old value. Pi shows one error when the session starts. Print and JSON modes have no UI, so they show nothing.

## Clean-up

The extension never deletes files, and a folder on disk keeps its files after a reboot. Let the system remove old ones. With systemd, put this line in `~/.config/user-tmpfiles.d/agent-tmp.conf` to remove files that are older than 7 days:

```text
d %h/.cache/agent-tmp 0700 - - 7d
```

`%h` is your home directory. The path must match the folder in `temp-dir.json`, or the rule cleans the wrong folder. Then enable the timer:

```bash
systemctl --user enable --now systemd-tmpfiles-clean.timer
```

## Limits

- `TMPDIR` changes when this extension loads. Files that Pi wrote before that stay in the old folder.
- Programs that use `/tmp` directly ignore `TMPDIR`.
- Workers start without this extension, but they inherit `TMPDIR` from the parent Pi process. They need no entry in `worker-extensions.json`.
- Node.js reads `TEMP` and `TMP` on Windows, not `TMPDIR`, so the extension has no useful effect there.

## Pi APIs used

| API | Purpose |
|-----|---------|
| `pi.on("session_start")` | Shows the error, registered only after a failure |
| `ctx.ui.notify()` | The error message |
