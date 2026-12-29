# relay

One chat for coding work across several repos. A Claude session named `me` (the relay) forwards your messages verbatim to Claude worker sessions and shows their replies.

```
you <-> relay ("me") <-> worker "api"    (Rex tab, repo api)
                     <-> worker "web"    (Rex tab, repo web)
                     <-> worker "web-2"  (Rex tab, repo web)
```

Workers do all the work. They are normal interactive sessions, so you can watch them and answer their permission prompts in their tabs.

## Requirements

- macOS
- Rex (tested with 1.0.1). `RELAY_REX` overrides the path to its CLI.
- Claude Code with mods (function hooks) (tested with 2.1.346)
- Node 22.18+ on `PATH`. `RELAY_NODE` overrides it.

## Install

```sh
git clone https://github.com/thadoos/rex-relay.git ~/.claude/relay
cd ~/.claude/relay
npm install
mkdir -p ~/.claude/agents ~/.local/bin
ln -s "$PWD/agents/relay.md" ~/.claude/agents/relay.md
ln -s "$PWD/bin/relay" ~/.local/bin/relay
ln -s "$PWD/bin/relay-repos" ~/.local/bin/relay-repos
```

`~/.local/bin` must be on your `PATH`; any other directory on it works too.

## Quick start

1. Register a repo: `relay-repos add ~/code/api`
2. In a Rex tab, run `relay`. Extra arguments are passed to `claude`. It starts with Remote Control on, so you can also open the session `me` in the Claude app on your phone.
3. Trust the relay folder when asked (once).
4. Ask for work: `in api, find out why the login test is flaky`. Confirm the start. The worker opens in its own tab. If Claude Code has never trusted that repo, answer the trust dialog there.
5. Read its replies in the chat, or type `/reports`.

## Usage

### Talking to the relay

Say things in plain words:

| You want | Example |
| --- | --- |
| Register a repo | "register ~/code/web" |
| Start a worker | "in web, fix the header" |
| An extra worker | "start a new one in web for the tests" |
| Pick model or effort (new workers only) | "start a worker in api on opus, high effort: ..." |
| Keep a new worker off your phone | "start a local-only worker in api: ..." |
| Check on workers (checks each live screen every time) | "what's going on?" |
| See a terminal's output | "show the logs of api" (last 100 lines, up to 500) |
| Show a pane | "focus api", "show the one waiting for approval" |
| Layout | "put web beside me 70/30", "zoom api", "swap api and web", "give web its own tab", "show all workers" |
| Open a terminal | "open a terminal in api", "open a pane next to web" |
| Run a command | "start dev in web", "run npm test in api" |
| Run in an open terminal | "run npm test in server" |
| Interrupt a terminal | "press ctrl+c in server" |
| Close a pane | "close shell" |
| Stop a worker | "stop web-2" |

- With no worker in the repo, the relay starts one. With one, it sends your message there; a busy worker picks it up between steps. With several, it asks which.
- Workers are named after the repo: `web`, `web-2`, and so on. Each repo gets a Rex session with the same name.
- For a running worker, change model or effort by typing `/model` or `/effort` in its tab.
- New workers start with Remote Control on, so you can open them in the Claude app and answer their prompts from your phone. Turn it off for one worker by asking, or for a repo or all repos with `relay-repos defaults --remote off`. For a running worker, type `/remote-control` in its tab.
- Layout requests only change what is shown. "show all workers" needs at least two.
- Running in an open terminal needs it at its shell prompt; workers and panes running Claude are refused. A half-typed line is cleared with Ctrl+C first. The relay waits up to 10 seconds, shows at most the last 100 lines and says if the command is still running. Commands are one line, up to 300 characters, and ones with `!!`-style history expansion are refused. Tested with zsh and bash; fish is untested.
- If focusing a pane does not switch the Rex window to it, turn on Remote Control in Rex Settings under General.
- A stopped worker's conversation is kept: `claude --resume <name>` reopens it. A worker resumed this way no longer reports to the relay.
- Closing the relay does not close workers.

### Forwarding and attachments

Your words are forwarded as typed. To address one of several workers, name it, for example `web-2: also update the docs`.

Images (PNG, JPEG, GIF, WebP) and PDFs you attach are saved to `~/.claude/relay-attachments`, and the worker gets `Attached file: <path>` lines after your message. You are told if one was not saved. Saved files are deleted after 7 days.

Workers can show you files with their share_file tool: screenshots, short recordings, PDFs, HTML, Markdown, text, CSV and zip. The relay sends each file to you in the chat, on your phone and at your desk, which uploads it through Anthropic, and leaves the file's caption and path out of the reply it shows. You can also ask for a file from an earlier report. Files outside the project (its git worktrees included) and temp folders need your approval, and links, secret-looking names, text that looks like it holds secrets and zips with secret-looking file names are refused. Zips always need your approval, since the contents of files inside them are not checked.

### Reports

A worker's replies, errors, interruptions and permission waits reach the relay automatically. By default each appears in the chat word for word.

`/reports` opens a board that groups workers as Needs you, Failed, Working, Done and Quiet (hidden until "Show all"). `/reports <worker>` opens one worker. There you can:

- page through open reports (`p`, `n`) and go back (`b`)
- reply to the worker directly
- view its history
- remove all its reports with "Done with <worker>"

Ask "what am I behind on?" (or name a worker or repo) for a catch-up in the panel.

Each finished reply is labelled by a small Haiku call, which can be wrong. Answered or read reports older than 7 days are deleted when the relay starts.

### relay-repos

```
relay-repos add [path] [--name <name>] [--desc <text>]
relay-repos rm [name]
relay-repos desc [name] <text>
relay-repos ls
relay-repos cmd add <name> <command> [--repo <repo>]
relay-repos cmd rm <name> [--repo <repo>]
relay-repos cmd ls [--repo <repo>]
relay-repos defaults [--repo <repo>] [--model <model>] [--effort <level>] [--remote <on|off>] [--clear]
```

- `add` defaults to the current folder and registers the git root if there is one.
- In `rm`, `desc` and `cmd`, the repo defaults to the current folder's. `defaults` without `--repo` applies to all repos.
- Quote `<text>` and `<command>` if they contain spaces.
- A good `--desc` helps the relay pick the right repo. You can also ask the relay to change or clear a repo's description; it asks you to confirm with a question (`set_repo_desc`).
- Saved commands are one line, up to 300 characters.
- `defaults` with no options shows the current defaults.

## Configuration

### Files

`repos.json` in the relay folder, normally edited with `relay-repos`:

```json
{
  "api": {
    "path": "/Users/you/code/api",
    "desc": "Backend API",
    "commands": { "dev": "npm run dev" },
    "model": "opus",
    "effort": "high"
  }
}
```

Only `path` is required.

`defaults.json`, next to it, sets the model, effort and Remote Control for all repos:

```json
{ "model": "sonnet", "effort": "medium", "remote": true }
```

Effort is `low`, `medium`, `high`, `xhigh` or `max`. A new worker uses what you name in the request, else the repo's setting, else `defaults.json`, else Claude Code's default. Remote Control is on unless one of these sets `remote` to `false`.

### Settings in `/config` (in the relay)

| Setting | Values | Default |
| --- | --- | --- |
| Worker reports | `reply`: each report becomes the relay's reply, without a model call. `panel`: reports stay in the panel only. `row`: the report is drawn where it arrives and the relay takes a short turn. `retype`: the model repeats it (can lose detail). | `reply` |
| Confirm worker actions | `always`, `never` (see below) | `always` |

### Environment variables

| Variable | Effect | Default |
| --- | --- | --- |
| `RELAY_NODE` | Node binary for `relay`, `relay-repos` and the relay's MCP server | `node` on `PATH` |
| `RELAY_CLAUDE` | Claude Code binary for the relay and workers | `claude` |
| `RELAY_CWD` | Folder the relay session runs in | the relay folder |
| `RELAY_REX` | Path to the Rex CLI | `/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex` |
| `RELAY_HOME` | Folder for `repos.json`, `defaults.json` and the worker and pane state. Set it for both `relay` and `relay-repos`. | the relay folder |

### Data directories

- `~/.claude/relay-reports` - worker reports
- `~/.claude/relay-attachments` - saved attachments

## Safety and limits

The relay asks you to confirm with a question, which you can also answer from your phone through Remote Control:

- starting a worker (shows the instruction, and any model, effort or Remote Control choice named)
- sending a message that is not exactly one of your last 5 prompts (a leading worker name and attachment lines are ignored). Each prompt covers one send.
- registering a repo
- running a command in a new pane that is not saved for the repo (run once, or run and save)
- running a command or pressing Ctrl+C in an open terminal, every time, saved commands included
- closing a pane, unless it is an idle shell the relay opened
- showing the logs of a pane of your own
- stopping a worker with unaddressed reports
- deleting a worker's reports through the relay ("Done with" asks only if something is unanswered)

Starts and sends containing hidden characters are refused.

"Confirm worker actions: never" turns off the start and send confirmations and the hidden-character refusal. A misled relay could then start or message workers on its own. The other confirmations stay.

Limits:

- Saved commands opened in a new pane run without asking.
- The relay has no shell or file tools. It can read terminal output through logs, and type into open terminals only after you confirm.
- Output of a command run in an open terminal is not checked for secrets and is sent to the chat (and your phone).
- There is no exit status, and the relay cannot answer programs waiting for input (ssh, REPLs, y/n prompts).
- It never answers a worker's permission prompt. Answer it in the worker's tab.
- It can send messages to any Claude session on the machine, not only workers.
- Verbatim forwarding is an instruction to the model. The confirmations are what catch a changed message.
- The send check ignores trailing lines that name any saved attachment, so the relay could attach an earlier one without asking.
- Workers are not confined to their repo. They work directly in the checkout, so two workers in one repo can collide.
- Workers load your global `CLAUDE.md` and plugins like any session.
- Only one relay can run at a time.
- Run `relay` inside Rex. Outside it, the relay has no pane of its own for layout requests.
