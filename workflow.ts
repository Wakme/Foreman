#!/usr/bin/env node
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve as resolvePath } from "node:path";

type JsonObject = Record<string, unknown>;

interface WorkflowConfig {
  agent: {
    cmd: string[];
  };
  state?: string;
  prompt_dir?: string;
  steps: WorkflowStep[];
}

interface WorkflowStep {
  name: string;
  skill?: string;
  prompt?: string;
  verify?: string[];
  retry?: number;
  required?: boolean;
}

interface WorkflowState {
  steps: Record<string, StepState>;
}

interface StepState {
  status: string;
  attempt: number;
  updated_at: string;
  [key: string]: unknown;
}

interface CliArgs {
  configPath: string;
  dryRun: boolean;
  force: boolean;
  fromStep?: string;
}

function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function loadJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function writeJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function readText(path?: string): string {
  if (!path) {
    return "";
  }
  return readFileSync(path, "utf8").trim();
}

function resolveFrom(root: string, value?: string): string | undefined {
  if (!value) {
    return undefined;
  }
  return isAbsolute(value) ? value : resolvePath(root, value);
}

function assertStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error(`\`${field}\` must be a list of strings`);
  }
  return value;
}

function assertConfig(value: JsonObject): WorkflowConfig {
  const agent = value.agent as JsonObject | undefined;
  const steps = value.steps;

  if (!agent || typeof agent !== "object") {
    throw new Error("`agent` is required");
  }
  assertStringArray(agent.cmd, "agent.cmd");

  if (!Array.isArray(steps)) {
    throw new Error("`steps` must be a list");
  }

  for (const step of steps) {
    if (!step || typeof step !== "object") {
      throw new Error("Each step must be an object");
    }
    const item = step as JsonObject;
    if (typeof item.name !== "string" || item.name.length === 0) {
      throw new Error("Each step needs a non-empty `name`");
    }
    if (item.verify !== undefined) {
      assertStringArray(item.verify, `${item.name}.verify`);
    }
  }

  return value as unknown as WorkflowConfig;
}

function formatCommand(value: string[] | undefined): string {
  return value?.join(" ") ?? "";
}

function runCommand(cmd: string[], cwd: string): SpawnSyncReturns<string> {
  const [command, ...args] = cmd;
  if (!command) {
    throw new Error("Cannot run an empty command");
  }
  return spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function renderPrompt(
  root: string,
  step: WorkflowStep,
  attempt: number,
  previousFeedback?: string,
): string {
  const skillText = readText(resolveFrom(root, step.skill));
  const promptText = readText(resolveFrom(root, step.prompt));
  const parts = [
    `# Workflow Step: ${step.name}`,
    "",
    "You are executing one step in a larger workflow.",
    "Focus only on this step, make the required code changes, then stop.",
  ];

  if (skillText) {
    parts.push("", "## Skill", skillText);
  }

  if (promptText) {
    parts.push("", "## Task Prompt", promptText);
  }

  if (previousFeedback) {
    parts.push(
      "",
      "## Previous Verification Feedback",
      "The previous attempt did not pass verification. Fix the issues below.",
      previousFeedback.trim(),
    );
  }

  if (step.verify) {
    parts.push(
      "",
      "## Completion Standard",
      `After your changes, the workflow will run: \`${formatCommand(step.verify)}\`.`,
      "The step is complete only when that verifier passes.",
    );
  }

  parts.push("", `Attempt: ${attempt}`);
  return `${parts.join("\n").trim()}\n`;
}

function stepStatus(state: WorkflowState, name: string): string | undefined {
  return state.steps[name]?.status;
}

function updateStep(
  state: WorkflowState,
  name: string,
  status: string,
  attempt: number,
  details: JsonObject = {},
): void {
  state.steps[name] = {
    status,
    attempt,
    updated_at: nowIso(),
    ...details,
  };
}

function buildFeedback(result: SpawnSyncReturns<string>): string {
  const chunks: string[] = [];
  if (result.stdout?.trim()) {
    chunks.push(`STDOUT:\n${result.stdout.trim()}`);
  }
  if (result.stderr?.trim()) {
    chunks.push(`STDERR:\n${result.stderr.trim()}`);
  }
  return chunks.join("\n\n") || `Command exited with code ${result.status ?? 1}.`;
}

function parseArgs(argv: string[]): CliArgs {
  const args = [...argv];
  const configPath = args.shift();
  if (!configPath) {
    throw new Error("Usage: node workflow.ts <config> [--dry-run] [--force] [--from <step>]");
  }

  const parsed: CliArgs = {
    configPath,
    dryRun: false,
    force: false,
  };

  while (args.length > 0) {
    const arg = args.shift();
    if (arg === "--dry-run") {
      parsed.dryRun = true;
    } else if (arg === "--force") {
      parsed.force = true;
    } else if (arg === "--from") {
      const fromStep = args.shift();
      if (!fromStep) {
        throw new Error("`--from` needs a step name");
      }
      parsed.fromStep = fromStep;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return parsed;
}

function runWorkflow(args: CliArgs): number {
  const configPath = resolvePath(args.configPath);
  const root = dirname(configPath);
  const config = assertConfig(loadJson<JsonObject>(configPath));
  const statePath = resolveFrom(root, config.state) ?? resolvePath(root, ".workflow/state.json");
  const promptDir = resolveFrom(root, config.prompt_dir) ?? resolvePath(root, ".workflow/prompts");
  const state: WorkflowState = existsSync(statePath)
    ? loadJson<WorkflowState>(statePath)
    : { steps: {} };

  mkdirSync(promptDir, { recursive: true });

  let shouldRun = args.fromStep === undefined;
  for (const step of config.steps) {
    if (args.fromStep === step.name) {
      shouldRun = true;
    }
    if (!shouldRun) {
      console.log(`skip ${step.name}: before --from ${args.fromStep}`);
      continue;
    }
    if (!args.force && stepStatus(state, step.name) === "passed") {
      console.log(`skip ${step.name}: already passed`);
      continue;
    }

    const maxAttempts = step.retry ?? 1;
    const required = step.required ?? true;
    let previousFeedback: string | undefined;
    let passed = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      console.log(`step ${step.name}: attempt ${attempt}/${maxAttempts}`);
      const prompt = renderPrompt(root, step, attempt, previousFeedback);
      const promptPath = resolvePath(promptDir, `${step.name}.attempt-${attempt}.md`);
      writeFileSync(promptPath, prompt, "utf8");

      if (args.dryRun) {
        console.log(`dry-run: rendered prompt ${relative(root, promptPath)}`);
      } else {
        const agentResult = runCommand([...config.agent.cmd, prompt], root);
        updateStep(
          state,
          step.name,
          agentResult.status === 0 ? "agent_done" : "agent_failed",
          attempt,
          {
            agent_returncode: agentResult.status ?? 1,
            agent_stdout: agentResult.stdout?.slice(-4000) ?? "",
            agent_stderr: agentResult.stderr?.slice(-4000) ?? "",
          },
        );
        writeJson(statePath, state);

        if (agentResult.status !== 0) {
          previousFeedback = buildFeedback(agentResult);
          continue;
        }
      }

      if (!step.verify) {
        updateStep(state, step.name, "passed", attempt, { prompt: promptPath });
        writeJson(statePath, state);
        passed = true;
        break;
      }

      const verifyResult = runCommand(step.verify, root);
      updateStep(
        state,
        step.name,
        verifyResult.status === 0 ? "passed" : "verify_failed",
        attempt,
        {
          prompt: promptPath,
          verify_returncode: verifyResult.status ?? 1,
          verify_stdout: verifyResult.stdout?.slice(-4000) ?? "",
          verify_stderr: verifyResult.stderr?.slice(-4000) ?? "",
        },
      );
      writeJson(statePath, state);

      if (verifyResult.status === 0) {
        console.log(`step ${step.name}: passed`);
        passed = true;
        break;
      }

      previousFeedback = buildFeedback(verifyResult);
      console.log(`step ${step.name}: verifier failed`);
    }

    if (!passed) {
      if (required) {
        console.error(`step ${step.name}: failed after ${maxAttempts} attempt(s)`);
        return 1;
      }
      console.log(`step ${step.name}: optional failure, continuing`);
    }
  }

  console.log(`workflow state: ${statePath}`);
  return 0;
}

try {
  process.exitCode = runWorkflow(parseArgs(process.argv.slice(2)));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`workflow error: ${message}`);
  process.exitCode = 2;
}
