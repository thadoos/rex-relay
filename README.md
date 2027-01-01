# relay

One chat for coding work across several repos. A Claude session named `me` (the relay) forwards your messages verbatim to Claude worker sessions and shows their replies.

```
you <-> relay ("me") <-> worker "api"    (Rex tab, repo api)
                     <-> worker "web"    (Rex tab, repo web)
                     <-> worker "web-2"  (Rex tab, repo web)
```

Workers do all the work. They are normal interactive sessions, so you can watch them and answer their permission prompts in their tabs.

## Requirements

- macOS. Windows and Linux are not supported yet.
- Rex, installed and running (tested with 1.0.1). `RELAY_REX` overrides the path to its CLI.
- Claude Code with mods (function hooks), installed as `claude` on your `PATH` and logged in (tested with 2.1.346). `RELAY_CLAUDE` overrides it.
- Node 22.18+ and npm on `PATH`. `RELAY_NODE` overrides the Node binary.
- git

## Install

`~/.local/bin` must be on your `PATH`; any other directory on it works too. To add it in zsh:

```sh
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc
source ~/.zshrc
```

Then install:

```sh
git clone https://github.com/thadoos/rex-relay.git ~/.claude/relay
cd ~/.claude/relay
npm install
mkdir -p ~/.claude/agents ~/.local/bin
ln -s "$PWD/agents/relay.md" ~/.claude/agents/relay.md
ln -s "$PWD/bin/relay" ~/.local/bin/relay
ln -s "$PWD/bin/relay-repos" ~/.local/bin/relay-repos
```

Check it with `relay-repos ls`. It should run without an error; no repos are registered yet.

## Quick start

1. Register a repo: `relay-repos add ~/code/api`. For tasks that fit no repo, such as creating a new one, also register the folder that holds your repos as `general`: `relay-repos add ~/code --name general --desc "Anything that fits no other repo"`
2. In a Rex tab, run `relay`. Extra arguments are passed to `claude`. It starts with Remote Control on, so you can also open the session `me` in the Claude app on your phone.
3. Trust the relay folder when asked (once).
4. Ask for work: `in api, find out why the login test is flaky`. Confirm the start. The worker opens in its own tab, in a Rex session named after the repo. Say "focus api" to see it. If Claude Code has never trusted that repo, answer the trust dialog there; the worker does nothing until you do.
5. Read its replies in the chat, or type `/reports`.

`relay` starts a new conversation. `relay resume` reopens your last relay conversation, and you can add `claude` options after it. Workers keep running either way. Replies sent while the relay was closed show on the `/reports` board but not in the chat, and unsent drafts in the panel are lost.

## Usage

### Talking to the relay

Say things in plain words:

| You want | Example |
| --- | --- |
| Register a repo | "register ~/code/web" |
| Start a worker | "in web, fix the header" |
| Force a new worker | "start a new one in web for the tests" |
| Force an existing worker | "web-2: also update the docs" |
| Pick model or effort (new workers only) | "start a worker in api on opus, high effort: ..." |
| Keep a new worker off your phone | "start a local-only worker in api: ..." |
| Check on workers (checks each live screen every time) | "what's going on?" |
| See a terminal's output | "show the logs of api" (last 100 lines, up to 500) |
| Show a pane | "focus api", "show the one waiting for approval" |
| Layout | "put web beside me 70/30", "zoom api", "swap api and web", "give web its own tab", "show all workers" |
| Open a terminal | "open a terminal in api", "open a pane next to web" |
| Run a command in a new pane (name a repo) | "start dev in web", "run npm test in api" |
| Run a command in an open terminal (name a pane) | "run npm test in server" |
| Interrupt a terminal | "press ctrl+c in server" |
| Close a pane | "close shell" |
| Close a Rex session | "close the api session", "clean up empty sessions" |
| Stop a worker | "stop web-2" |

- The relay picks the worker for you. A message related to a worker's current or recent task goes to that worker; a busy one picks it up between steps. An unrelated task starts a new worker. Name a worker or say "new" to decide yourself. It asks only when several workers match equally.
- Workers in one repo share the same checkout, so parallel tasks there can touch the same files.
- Workers are named after the repo: `web`, `web-2`, and so on. Each repo gets a Rex session with the same name. When its last pane closes, the relay removes the session, so the sidebar only lists repos with something open.
- For a running worker, change model or effort by typing `/model` or `/effort` in its tab.
- The relay can choose a new worker's model and effort from the task: `relay-repos defaults --suggest auto` picks without asking, `ask` checks with you first, and `off` (the default) does neither. Small wording edits get sonnet, low; large or design-heavy work opus, high; the most open-ended or creative work fable, medium; normal work keeps your defaults. It never applies when you name a model or effort, or the repo has its own.
- New workers start with Remote Control on, so you can open them in the Claude app and answer their prompts from your phone. Turn it off for one worker by asking, for all repos with `relay-repos defaults --remote off`, or for one repo by adding `--repo api`. For a running worker, type `/remote-control` in its tab.
- Layout requests only change what is shown. "show all workers" needs at least two.
- Running in an open terminal needs it at its shell prompt; workers and panes running Claude are refused. A half-typed line is cleared with Ctrl+C first. The relay waits up to 10 seconds, shows at most the last 100 lines and says if the command is still running. Commands are one line, up to 300 characters, and ones with `!!`-style history expansion are refused. Tested with zsh and bash; fish is untested.
- If focusing a pane does not switch the Rex window to it, turn on Rex's own Remote Control setting (Rex Settings, under General). It is separate from Claude's Remote Control.
- Stopping a worker deletes its reports, but its conversation is kept: `claude --resume <name>` reopens it. A worker resumed this way no longer reports to the relay.
- Closing the relay does not close workers.

### When a worker needs you

1. The relay shows that the worker is waiting, and `/reports` lists it under Needs you.
2. For a permission prompt, say "focus api" and answer it in the worker's tab, or open the worker in the Claude app if it has Remote Control on. A reply in the relay chat does not answer a permission prompt.
3. For a question in its reply, answer in the relay chat, in `/reports`, or directly in the worker's tab.

### Saved commands

Save the commands you run often in a repo, then start them by name:

```sh
relay-repos cmd add dev "npm run dev" --repo web
```

"start dev in web" now opens a pane running `npm run dev`, without asking. The pane stays open when the command ends. To change a saved command, remove it with `relay-repos cmd rm` and add it again.

### Forwarding and attachments

Your words are forwarded as typed. To choose the worker yourself, name it, for example `web-2: also update the docs`.

Images (PNG, JPEG, GIF, WebP) and PDFs you attach are saved to `~/.claude/relay-attachments`, and the worker gets `Attached file: <path>` lines after your message. You are told if one was not saved. Saved files are deleted after 7 days.

Workers can show you files with their share_file tool: screenshots, short recordings, PDFs, HTML, Markdown, text, CSV and zip. The relay sends each file to you in the chat, on your phone and at your desk, which uploads it through Anthropic, and leaves the file's caption and path out of the reply it shows. You can also ask for a file from an earlier report. Files in the project, its git worktrees and temp folders are shared without asking. Files anywhere else need your approval, which you give in the worker's tab or the Claude app. Links, secret-looking names, text that looks like it holds secrets and zips with secret-looking file names are refused. Zips always need your approval, since the contents of files inside them are not checked.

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
relay-repos defaults [--repo <repo>] [--model <model>] [--effort <level>] [--remote <on|off>] [--suggest <auto|ask|off>] [--clear]
```

- `add` defaults to the current folder and registers the git root if there is one.
- In `rm`, `desc` and `cmd`, the repo defaults to the current folder's. `defaults` without `--repo` applies to all repos.
- Quote `<text>` and `<command>` if they contain spaces.
- A good `--desc` helps the relay pick the right repo. You can also ask the relay to change or clear a repo's description; it asks you to confirm with a question.
- Saved commands are one line, up to 300 characters.
- `defaults` with no options shows the current defaults.
- `--suggest` sets model suggestions for all repos and cannot be combined with `--repo`.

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

Only `path` is required. `"remote": false` turns Remote Control off for new workers in that repo.

`defaults.json`, next to it, sets the model, effort and Remote Control for all repos:

```json
{ "model": "sonnet", "effort": "medium", "remote": true }
```

Effort is `low`, `medium`, `high`, `xhigh` or `max`. A new worker uses what you name in the request, else the repo's setting, else `defaults.json`, else Claude Code's default. Remote Control is on unless one of these sets `remote` to `false`.

### Settings in `/config` (in the relay)

| Setting | Values | Default |
| --- | --- | --- |
| Worker reports | `reply`: each report becomes the relay's reply, without a model call (except when files are shared or you have just typed). `panel`: reports stay in the panel only, except ones that share files. `row`: the report is drawn where it arrives and the relay takes a short turn. `retype`: the model repeats it (can lose detail). | `reply` |
| Confirm worker actions | `always`, `never` (see below) | `always` |

### Environment variables

| Variable | Effect | Default |
| --- | --- | --- |
| `RELAY_NODE` | Node binary for `relay`, `relay-repos` and the relay's MCP server | `node` on `PATH` |
| `RELAY_CLAUDE` | Claude Code binary for the relay and workers | `claude` |
| `RELAY_CWD` | Folder the relay session runs in | the relay folder |
| `RELAY_REX` | Path to the Rex CLI | `/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex` |
| `RELAY_HOME` | Folder for `repos.json`, `defaults.json` and the worker and pane state. Set it for both `relay` and `relay-repos`. It must be an existing folder; use an absolute path. | the relay folder |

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

Starts containing hidden characters are refused, and so are sends, unless the message is exactly what you typed.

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

## Update

```sh
cd ~/.claude/relay
git pull
npm install
```

Then restart the relay. Workers already running keep the old version until you stop them and start new ones.

## Uninstall

Stop your workers and close the relay, then:

```sh
rm ~/.claude/agents/relay.md ~/.local/bin/relay ~/.local/bin/relay-repos
rm -r ~/.claude/relay ~/.claude/relay-reports ~/.claude/relay-attachments
```

This also deletes your registered repos, saved commands, reports and saved attachments.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| `relay: command not found` | Add `~/.local/bin` to your `PATH` (see Install), then open a new terminal. |
| `relay: node not found` | Put Node 22.18+ on your `PATH` or set `RELAY_NODE`. |
| `no previous relay session to resume` | Start one with `relay`. A session is saved once you type a prompt in it. |
| Syntax errors when running `relay-repos` | Check that `node --version` is 22.18 or newer. |
| `a session named me is already running` | Close the other relay first. Only one can run at a time. |
| `Rex is not reachable` | Check that Rex is running. If it is not in `/Applications`, set `RELAY_REX`. |
| The relay has no tools | Run `npm install` in the relay folder, check the Node version, then restart the relay. `/mcp` shows the server's state. |
| A worker never reports | Say "focus api" (the worker's name) and check for a trust dialog or prompt. Workers reopened with `claude --resume` do not report. |
| The reports panel does not open by itself | Type `/reports`. It does not open by itself in a narrow terminal, or after you close it. |
