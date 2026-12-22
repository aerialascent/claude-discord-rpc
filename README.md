<img src="assets/icon.png" width="96" alt="">

# Discord Rich Presence for Claude Code

A Claude Code plugin that shows what Claude is doing on your Discord profile:

    Playing Claude Code
    Opus 5.6 Extra・79.6K tokens
    Working・3.2K tokens

The second line is the model, effort level and tokens used this session. The third line is one of:

| Status | Meaning |
| --- | --- |
| `Working・3.2K tokens` | Output tokens written since your last prompt. Goes up as each step finishes. |
| `Working・2 subagents` | How many subagents are running. |
| `Idle・10m 58s` | How long Claude has been waiting for you. |

If you have several sessions open, it shows the one you prompted last. It disappears when your
sessions end, or after 30 minutes without activity.

## Install

You need the Discord desktop app and [Node.js](https://nodejs.org) 18.17 or later. Tested on macOS.
Linux should work too, but has not been tested. Windows is not supported.

1. Create an application at <https://discord.com/developers/applications>. Any name works, because the
   plugin sets the one Discord shows.
2. Copy its **Application ID** from the General Information page. It is public, not a secret.
3. Install the plugin with that ID:

   ```bash
   claude plugin marketplace add aerialascent/claude-discord-rpc
   claude plugin install discord-presence@aerialascent --config client_id=YOUR_APPLICATION_ID
   ```

4. Start a new Claude Code session.

## Options

| Option | Values |
| --- | --- |
| `client_id` | Your Discord application ID. Required. |
| `token_count` | The number on the second line. `session` (default) counts input, output and cache writes, subagents included. `total` adds cache reads, so it grows quickly. `context` is what is in the context window now. |

To use another icon, change `ICON` in `scripts/daemon.mjs` to an https link to your image.

## Privacy

Discord gets the model, effort level, token counts, idle time and number of subagents. Prompts, file
names and project names are never sent. Models the plugin does not recognise show as "Claude".

The plugin talks only to the Discord app on your computer. It reads Claude Code's own session files to
get these numbers, and makes no network requests itself.

## If nothing shows

- Turn on activity sharing in Discord, under **Settings > Activity Privacy**.
- Read `daemon.log` in the plugin's folder under `~/.claude/plugins/data/`. "Invalid Client ID" means
  the application ID is wrong.

## Development

Run the tests with `node --test` (Node 20.11 or later).

## Uninstall

```bash
claude plugin uninstall discord-presence@aerialascent
```

[MIT licensed](LICENSE). This is an unofficial project, not affiliated with Anthropic or Discord. Claude and the Claude logo
belong to Anthropic.
