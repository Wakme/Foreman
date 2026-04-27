# Foreman

![Foreman icon](assets/foreman-icon.png)

Foreman is a small workflow runner for long-running agent tasks.

The core idea is to keep workflow state outside the agent conversation:

- A JSON config defines ordered steps.
- Each step renders a self-contained prompt from a Skill and task prompt.
- The runner invokes the configured agent command.
- A verifier checks the result independently.
- State is written to `.workflow/state.json`, so progress can resume later.

## Run The Example

```bash
npm run workflow -- workflow.example.json --dry-run --force
```

The example renders a prompt for one article-editing step and verifies that the article title exists.

## Config Shape

```json
{
  "agent": {
    "cmd": ["claude", "--resume", "-p"]
  },
  "state": ".workflow/state.json",
  "prompt_dir": ".workflow/prompts",
  "steps": [
    {
      "name": "move-config",
      "skill": "skills/move-config.md",
      "prompt": "prompts/move-config.md",
      "verify": ["bash", "scripts/verify-config.sh"],
      "retry": 3,
      "required": true
    }
  ]
}
```

The agent command receives the rendered prompt as the final argument. For example, `["claude", "--resume", "-p"]` becomes:

```bash
claude --resume -p "<rendered prompt>"
```

Use `--from <step-name>` to resume from a specific step, and `--force` to rerun steps that already passed.
