# Bellows agent Action

Start a [Bellows](https://github.com/Bellows-AI/bellows) agent from a GitHub Actions workflow. The Action calls the
board's invoke API, passes the workflow event to the agent as typed input, and can wait until the task it started
settles. The agent runs as an ordinary Bellows task, so you follow it and review its pull request on the board.

You need the agent's id (its UUID, not its slug), an agent token (`agt_...`) stored as a repository secret, and the
https address of your board.

## Inputs

Defaults for the event, merged under your own `input`: the Action sends the pull request or issue fields under
hyphenated keys (`pr-number`, `pr-title`, `pr-body`, `issue-number`, `issue-title`, `comment-body`, ...), the run link
as `run-url`, and the run's `source_url`. Event text is cut at 4096 characters. Keys the agent does not declare are
ignored by the board, and the Action prints a notice naming them.

| Input | Default | What it does |
| --- | --- | --- |
| `board-url` | required | Origin of your board. `http` is accepted only for `localhost`. |
| `agent` | required | The agent's id (its UUID), not its slug. |
| `token` | required | The agent token (`agt_...`), from a secret. |
| `input` | `{}` | A JSON object merged over the event defaults, key by key. |
| `repo` | agent default | Target repository, `owner/name`. |
| `base-branch` | agent default | Base branch for the task. |
| `reply` | `auto` | `auto` replies to the issue thread on `issues` and `issue_comment` events on a plain issue; `pr` and `issue` name the event's thread; `none` sends no reply. |
| `wait` | `false` | `true` keeps the step open until the task settles. |
| `timeout` | `3600` | Seconds to wait, 1 to 21600. |
| `dedupe-key` | generated | Overrides `repository/workflow/job/run_id/run_attempt[/matrix-hash]`. At most 256 characters, no control characters. |
| `fail-on` | `failed,blocked,question,canceled` | Statuses that fail the step. A timeout or an interrupt always fails it. |
| `matrix` | empty | Pass `${{ toJSON(matrix) }}` in a matrix job so each leg gets its own key. |

## Outputs

| Output | Value |
| --- | --- |
| `invocation-id` | The invocation id. |
| `task-id` | The task id. |
| `task-url` | The task's address on the board. |
| `status` | `invoked` without `wait`, otherwise the last status: `succeeded`, `failed`, `blocked`, `question`, `canceled`, `timeout` or `interrupted`. |
| `summary` | The agent's summary once the task settled. |

## Examples

Replace `ACTION_SHA` with the full commit SHA of the version you use.

Review a pull request when it is labeled, and wait for the result:

```yaml
name: Review with Bellows
on:
  pull_request:
    types: [labeled]
permissions:
  contents: read
jobs:
  review:
    if: github.event.label.name == 'bellows'
    runs-on: ubuntu-latest
    steps:
      - uses: Bellows-AI/agent-action@ACTION_SHA
        with:
          board-url: https://board.example.com
          agent: ${{ vars.BELLOWS_AGENT_ID }}
          token: ${{ secrets.BELLOWS_AGENT_TOKEN }}
          wait: true
```

Triage new issues and let the agent answer in the issue thread:

```yaml
name: Triage with Bellows
on:
  issues:
    types: [opened]
permissions:
  contents: read
jobs:
  triage:
    runs-on: ubuntu-latest
    steps:
      - uses: Bellows-AI/agent-action@ACTION_SHA
        with:
          board-url: https://board.example.com
          agent: ${{ vars.BELLOWS_AGENT_ID }}
          token: ${{ secrets.BELLOWS_AGENT_TOKEN }}
          reply: auto
```

Run one task per matrix leg:

```yaml
name: Nightly
on:
  workflow_dispatch:
permissions:
  contents: read
jobs:
  agent:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        repo: [acme/notes-api, acme/notes-web]
    steps:
      - uses: Bellows-AI/agent-action@ACTION_SHA
        with:
          board-url: https://board.example.com
          agent: ${{ vars.BELLOWS_AGENT_ID }}
          token: ${{ secrets.BELLOWS_AGENT_TOKEN }}
          repo: ${{ matrix.repo }}
          matrix: ${{ toJSON(matrix) }}
```

## Security

- Pull requests from forks receive no secrets, so the step fails with a message that the token is empty. That is
  intended.
- `pull_request_target` runs with secrets. Never check out or run code from the pull request head in the job that uses
  this Action. No example here does, and the Action prints a warning under that event.
- The token is masked before anything is printed and is scrubbed from every message, annotation, output and summary.

## Retries and re-runs

A re-run of a workflow is a new run attempt and starts a new task. A retried request inside one attempt returns the
task it already started, because every invoke carries a dedupe key. Override the key with `dedupe-key`. While waiting,
a poll with no answer, a malformed answer or a server error is asked again until `timeout`; a board refusal with an
error code (a 404, say) ends the wait at once.

## License

MIT
