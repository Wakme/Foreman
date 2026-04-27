# Foreman

![Foreman icon](assets/foreman-icon.png)

Foreman is a small workflow runner for long-running agent tasks.

The core idea is to keep workflow state outside the agent conversation:

- A JSON config defines ordered steps.
- Each step renders a self-contained prompt from a Skill and task prompt.
- The runner invokes a configured agent adapter.
- A verifier checks the result independently.
- State is written to `.workflow/state.json`, so progress can resume later.
- Branches and loops are represented as workflow edges, not agent memory.

## Run The Example

```bash
npm run workflow -- workflow.example.json --dry-run --force
```

The example renders a prompt for one article-editing step and verifies that the article title exists.

## Workflow Viewer

Foreman includes a small static workflow viewer:

```bash
npm run viewer
```

Then open:

```txt
http://localhost:4173
```

The viewer can render the built-in sample, pasted JSON, or an uploaded workflow config. It highlights branches, loops, retry counts, verifiers, and the configured agent adapter.

To try branching and looping without invoking a real agent:

```bash
npm run workflow -- workflow.branching.example.json --dry-run --force
```

## Config Shape

```json
{
  "agent": {
    "type": "codex",
    "cmd": ["codex", "exec"],
    "prompt_arg": "append"
  },
  "state": ".workflow/state.json",
  "prompt_dir": ".workflow/prompts",
  "start": "move-config",
  "max_transitions": 100,
  "steps": [
    {
      "name": "move-config",
      "skill": "skills/move-config.md",
      "prompt": "prompts/move-config.md",
      "verify": ["bash", "scripts/verify-config.sh"],
      "retry": 3,
      "required": true,
      "branches": [
        {
          "when": "passed",
          "next": "rename-package"
        },
        {
          "when": "failed",
          "next": null
        }
      ]
    },
    {
      "name": "rename-package",
      "skill": "skills/rename-package.md",
      "prompt": "prompts/rename-package.md",
      "verify": ["bash", "scripts/verify-package.sh"],
      "retry": 2,
      "required": true,
      "max_runs": 2,
      "next": null
    }
  ]
}
```

## Agent Adapters

Foreman supports three adapter types:

- `command`: run any command. You must provide `cmd`.
- `codex`: run Codex CLI. Defaults to `["codex", "exec"]`.
- `adk`: run an ADK command. Defaults to `["adk", "run"]`.

`prompt_arg` controls how the rendered prompt is passed:

- `append`: append the prompt as the final command argument.
- `stdin`: send the prompt through stdin.

For example:

```json
{
  "agent": {
    "type": "adk",
    "cmd": ["adk", "run", "my_agent"],
    "prompt_arg": "stdin"
  }
}
```

## Branches And Loops

Without `next` or `branches`, steps run in array order.

Use `next` for a fixed transition:

```json
{
  "name": "step-a",
  "next": "step-b"
}
```

Use `branches` for conditional transitions:

```json
{
  "name": "step-a",
  "branches": [
    { "when": "passed", "next": "step-b" },
    { "when": "failed", "next": null }
  ]
}
```

Loops are just edges that point back to an earlier step. Add `max_runs` to stop accidental infinite loops:

```json
{
  "name": "review",
  "max_runs": 3,
  "branches": [
    { "when": "passed", "next": "review" }
  ]
}
```

Supported branch `when` values are `passed`, `failed`, `agent_failed`, `verify_failed`, `optional_failed`, and `always`.

Use `--from <step-name>` to resume from a specific step, and `--force` to rerun steps that already passed.
