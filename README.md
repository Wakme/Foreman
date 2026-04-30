# Foreman

<img src="assets/foreman-icon.png" alt="Foreman icon" width="240" />

Foreman is a small workflow runner for long-running agent tasks.

The core idea is to keep workflow state outside the agent conversation:

- A JSON config defines ordered steps.
- Each step renders a self-contained prompt from a Skill and task prompt.
- The runner invokes Codex CLI.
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

The viewer can render the built-in sample, pasted JSON, or an uploaded workflow config. It highlights branches, loops, retry counts, verifiers, and Codex CLI execution.

To try branching and looping without invoking a real agent:

```bash
npm run workflow -- workflow.branching.example.json --dry-run --force
```

## Config Shape

```json
{
  "agent": {
    "cmd": ["codex", "exec"]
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

## Codex CLI

Foreman only supports Codex CLI as the agent backend. By default, it runs:

```bash
codex exec "<rendered prompt>"
```

You can override the command if your local Codex wrapper needs extra flags:

```json
{
  "agent": {
    "cmd": ["codex", "exec", "--model", "gpt-5.4"]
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
