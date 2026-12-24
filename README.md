# Discord Rich Presence for Claude Code

A Claude Code plugin that shows what Claude is doing on your Discord profile:

    Playing Claude Code
    Opus 5.6 Extra・79.6K tokens
    Working・3.2K tokens

The second line is the model, effort level and tokens used by all sessions since the status came on. The third
line is one of:

| Status | Meaning |
| --- | --- |
| `Working・3.2K tokens` | Output tokens written since Claude started working. Goes up as each step finishes. |
| `Working・44s` | How long Claude has been working, until its first step finishes and there are tokens to count. |
| `Working・2 subagents` | How many subagents are running. |
| `Working・2 threads (3 subagents)` | How many sessions are working at once, with their subagents if there are any. |
| `Idle・10m 58s` | How long since any session was working. |

With several sessions open, the model and effort level are those of the one you prompted last, leaving out
idle ones while another is working. The token count covers the same time as Discord's timer: sessions that
have ended still count, and what a resumed session used before does not. It starts again from zero once the
status has disappeared. The status updates every few seconds and stays, as `Idle`, for as long as a
session is open. It disappears when they all end, or after a day without activity.

## Install

You need the Discord desktop app and [Node.js](https://nodejs.org) 18.17 or later. It works on macOS
and Windows. Linux should work too, but has not been tested.

1. Create an application at <https://discord.com/developers/applications>. Any name works, because the
   plugin sets the one Discord shows.
2. Copy its **Application ID** from the General Information page. It is public, not a secret.
3. Install the plugin with that ID:

   ```bash
   claude plugin marketplace add aerialascent/claude-discord-rpc
   claude plugin install discord-presence@aerialascent --config client_id=YOUR_APPLICATION_ID
   ```

4. Start a new Claude Code session.

## T3 Code

Claude threads in [T3 Code](https://github.com/pingdotgg/t3code) use the plugins you installed in Claude
Code, so the steps above are all you need. T3 Code closes Claude a couple of minutes after each reply. The
status stays on `Idle` until you quit T3 Code, or for a day without activity.

- Only Claude threads count. Codex and other agents do not load Claude Code plugins.
- The Discord app has to be open on the computer that runs the agent. It will not show for WSL, SSH or
  other remote environments.
- For a Claude account with its own `CLAUDE_CONFIG_DIR` path, install the plugin there too: put
  `CLAUDE_CONFIG_DIR=THAT_PATH` in front of both commands.

## Options

| Option | Values |
| --- | --- |
| `client_id` | Your Discord application ID. Required. |
| `token_count` | The number on the second line. `session` (default) counts the input, output and cache writes of all sessions, subagents included. `total` adds cache reads, so it grows quickly. `context` is what is in the context window of one session now. |

To use another icon, change `ICON` in `scripts/daemon.mjs` to an https link to your image.

## Privacy

Discord gets the model, effort level, token counts, working and idle time, and number of threads and subagents. Prompts, file
names and project names are never sent. Models the plugin does not recognise show as "Claude".

The plugin talks only to the Discord app on your computer. It reads Claude Code's own session files to
get these numbers, and makes no network requests itself.

## If nothing shows

- Turn on activity sharing in Discord, under **Settings > Activity Privacy**.
- Make sure `node --version` works in a new terminal window. Claude Code itself does not need Node.js,
  but this plugin does.
- Read `daemon.log` in the plugin's folder under `~/.claude/plugins/data/` (on Windows,
  `%USERPROFILE%\.claude\plugins\data\`). "Invalid Client ID" means the application ID is wrong.
- If the status comes and goes, check your internet connection. Discord drops every app's status when it
  goes offline, and the plugin puts it back a few seconds after Discord returns.

## Development

Run the tests with `node --test` (Node 20.11 or later). On Windows, quit Discord first. The hooks
run in Windows PowerShell there; set `HOOK_SHELL` to `pwsh` or `sh` to test PowerShell 7 or Git Bash.

## Uninstall

```bash
claude plugin uninstall discord-presence@aerialascent
```

[MIT licensed](LICENSE). This is an unofficial project, not affiliated with Anthropic or Discord. Claude and the Claude logo
belong to Anthropic.
