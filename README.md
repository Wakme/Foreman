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

In `--dry-run` mode, Foreman renders execution and verifier prompts but does not invoke Codex or shell verifiers.

You can inject workflow variables from the CLI:

```bash
npm run workflow -- workflow.template.example.json --dry-run --force --var SKILL_NAME=article-reviewer
```

During real runs, Foreman now streams agent and verifier stdout/stderr directly to the terminal and also writes per-attempt log files under `prompt_dir/logs/`.

To try an agent-based reviewer instead of a shell verifier:

```bash
npm run workflow -- workflow.agent-review.example.json --force
```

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
  "vars": {
    "SKILL_NAME": "article-reviewer"
  },
  "agents": {
    "reviewer": {
      "cmd": ["codex", "exec", "--model", "gpt-5.4"]
    }
  },
  "state": ".workflow/state.json",
  "prompt_dir": ".workflow/prompts",
  "start": "move-config",
  "max_transitions": 100,
  "steps": [
    {
      "name": "move-config",
      "agent": "reviewer",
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

## Variables And Templates

Foreman supports `{{NAME}}` interpolation in workflow config strings. Variables come from `vars`, matching environment variables, and `--var NAME=value` flags. Precedence is:

1. `--var NAME=value`
2. environment variable `NAME`
3. `vars.NAME` default from the workflow file

Supported interpolation targets include:

- `state`
- `prompt_dir`
- `step.name`
- `step.skill`
- `step.prompt`
- `step.prompt_inline`
- each string inside `step.verify`

Example:

```json
{
  "vars": {
    "SKILL_NAME": ""
  },
  "steps": [
    {
      "name": "gen-{{SKILL_NAME}}",
      "skill": "docs/skills/{{SKILL_NAME}}/SKILL.md",
      "prompt_inline": "Generate eval cases for {{SKILL_NAME}}",
      "verify": ["python3", "scripts/validate.py", "docs/eval/cases/{{SKILL_NAME}}/faq.jsonl"]
    }
  ]
}
```

Run it with either:

```bash
npm run workflow -- workflow.json --var SKILL_NAME=rider_complaint
```

or:

```bash
SKILL_NAME=rider_complaint npm run workflow -- workflow.json
```

Unknown template variables fail fast with a workflow error.

## Inline Prompts

Use `prompt` for a Markdown file path, or `prompt_inline` for a short inline task. A step cannot define both.

```json
{
  "name": "git-commit",
  "prompt_inline": "Run git add docs/eval/cases/{{SKILL_NAME}} and commit with message feat: add {{SKILL_NAME}} eval cases"
}
```

Inline prompts are rendered into the same execution prompt format as file-backed prompts, so retry feedback and verifier instructions still work the same way.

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

You can also define named agent profiles and select them per step:

```json
{
  "agent": {
    "cmd": ["codex", "exec"]
  },
  "agents": {
    "reviewer": {
      "cmd": ["codex", "exec", "--model", "gpt-5.4"]
    }
  },
  "steps": [
    {
      "name": "review",
      "agent": "reviewer"
    }
  ]
}
```

`agent` is the default executor. `agents` defines named Codex CLI profiles. `step.agent` opts one step into a named profile.

## Verifiers

Foreman supports two verifier shapes.

Use a shell command verifier:

```json
{
  "verify": ["bash", "scripts/verify-config.sh"]
}
```

Use an agent verifier:

```json
{
  "verify": {
    "type": "agent",
    "agent": "reviewer",
    "skill": "skills/article-reviewer.md",
    "prompt": "prompts/review-article-title.md",
    "pass": {
      "stdout_includes": "VERDICT: PASS"
    }
  }
}
```

Agent verifiers run in a fresh Codex CLI session, just like normal execution steps. The `pass` block is required for deterministic evaluation: Foreman only marks the step as passed when the verifier exits successfully and the configured pass rule matches its output.

## Logs

Foreman keeps execution visible in two ways during non-dry runs:

- stdout and stderr stream live into the terminal while the step is running
- full logs are written to `prompt_dir/logs/` for each agent and verifier attempt

The workflow state file also records:

- `agent_stdout_log`
- `agent_stderr_log`
- `verify_stdout_log`
- `verify_stderr_log`

So if a Claude or Codex run stalls midway, you can tail the active log file directly.

## Step Outputs

Steps can extract structured outputs from the execution agent's stdout and reuse them later with `{{steps.step_name.outputs.key}}`.

```json
{
  "steps": [
    {
      "name": "gen-faq",
      "prompt_inline": "Generate the FAQ cases and print OUTPUT_PATH: <path>",
      "outputs": {
        "output_path": "OUTPUT_PATH: (.+)"
      }
    },
    {
      "name": "gen-conv",
      "prompt_inline": "Generate conv cases from {{steps.gen-faq.outputs.output_path}}"
    }
  ]
}
```

Each `outputs` value is a regular expression. Foreman captures the first matching group, trims it, stores it in workflow state, and makes it available to later steps. If a declared output does not match stdout, the step is treated as failed and retried like any other execution failure.

In `--dry-run`, downstream output references only work when those outputs already exist in the saved workflow state, because no execution stdout is produced.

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

Use `--from <step-name>` to resume from a specific step, `--force` to rerun steps that already passed, and `--var NAME=value` to override workflow variables.
