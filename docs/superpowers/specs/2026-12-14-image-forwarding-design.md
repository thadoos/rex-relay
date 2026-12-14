# Forwarding images from Me to workers

## Intent

Images sent to the relay session (Me) should reach the worker as images, not as a written description.

## Constraints

- `start` and `SendMessage` carry text only, so an image travels as a file path.
- The relay model has no tool to read or write files.

## Approaches

| Approach | Trade-off |
|---|---|
| Prompt rule: Me forwards the temp path it already sees | Tiny, but temp files can vanish and some input routes may give no path |
| **Relay mod saves the images and gives Me the paths (chosen)** | Durable files from any source; needs cleanup, and the model still copies the path |
| `SendFile` | Still needs a saved file, cannot reach a new worker's first instruction, unverified here |

## Design

1. On `prompt.submit` with a typed origin, the relay mod reads each image in `e.attachments` with `$.prompt.media` (all slices) and writes it to `~/.claude/relay-attachments/` under a unique name.
2. The mod adds the saved paths to `e.context`.
3. `agents/relay.md` tells Me to include those paths in the `instruction` or `message` when the text is meant for a worker.
4. Workers launch with `--add-dir ~/.claude/relay-attachments` so reading does not prompt.
5. If an image cannot be saved, the user sees why and Me is told it was not saved.

My calls:

- Files older than 7 days are deleted when the relay starts and each time a new one is saved.
- Images and PDF (`document`) attachments are saved, the latter if the test shows they can be read. Audio is ignored.

## Out of scope

- Images in the reports panel reply box (text input).
- Workers on other machines.

## Verify first

A throwaway test, before the rest is built:

- The mod can read and save a pasted image, and one attached from a phone.
- A worker can read the saved file without a permission prompt.
- Whether workers started before this change prompt when reading it.

## Left to the builder

File naming, how the home directory is resolved, and the exact wording of the context and prompt rule.
