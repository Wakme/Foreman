#!/usr/bin/env node
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve as resolvePath } from "node:path";

type JsonObject = Record<string, unknown>;
type AgentType = "command" | "codex" | "adk";
type PromptMode = "append" | "stdin";
type StepStatus = "passed" | "agent_failed" | "verify_failed" | "optional_failed" | "skipped";

interface WorkflowConfig {
  agent: AgentConfig;
  state?: string;
  prompt_dir?: string;
  start?: string;
  max_transitions?: number;
  steps: WorkflowStep[];
}

interface AgentConfig {
  type?: AgentType;
  cmd?: string[];
  prompt_arg?: PromptMode;
  env?: Record<string, string>;
}

interface WorkflowStep {
  name: string;
  skill?: string;
  prompt?: string;
  verify?: string[];
  retry?: number;
  required?: boolean;
  max_runs?: number;
  next?: string | null;
  branches?: WorkflowBranch[];
}

interface WorkflowBranch {
  when: BranchWhen;
  next?: string | null;
}

type BranchWhen =
  | "always"
  | "passed"
  | "failed"
  | "agent_failed"
  | "verify_failed"
  | "optional_failed"
  | BranchCondition;

interface BranchCondition {
  status?: StepStatus | "failed";
  verify_stdout_includes?: string;
  verify_stderr_includes?: string;
  agent_stdout_includes?: string;
  agent_stderr_includes?: string;
}

interface WorkflowState {
  steps: Record<string, StepState>;
  cursor?: string | null;
  updated_at?: string;
}

interface StepState {
  status: string;
  attempt: number;
  run_count: number;
  updated_at: string;
  [key: string]: unknown;
}

interface StepRunResult {
  status: StepStatus;
  attempt: number;
  runCount: number;
  details: JsonObject;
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

function assertStringRecord(value: unknown, field: string): Record<string, string> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`\`${field}\` must be an object`);
  }
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string") {
      throw new Error(`\`${field}.${key}\` must be a string`);
    }
  }
  return value as Record<string, string>;
}

function assertAgent(value: unknown): AgentConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("`agent` is required");
  }
  const agent = value as JsonObject;
  const type = agent.type ?? "command";
  if (type !== "command" && type !== "codex" && type !== "adk") {
    throw new Error("`agent.type` must be command, codex, or adk");
  }
  if (agent.cmd !== undefined) {
    assertStringArray(agent.cmd, "agent.cmd");
  }
  if (agent.prompt_arg !== undefined && agent.prompt_arg !== "append" && agent.prompt_arg !== "stdin") {
    throw new Error("`agent.prompt_arg` must be append or stdin");
  }
  assertStringRecord(agent.env, "agent.env");
  return agent as unknown as AgentConfig;
}

function assertBranches(value: unknown, stepName: string): WorkflowBranch[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error(`\`${stepName}.branches\` must be a list`);
  }
  for (const branch of value) {
    if (!branch || typeof branch !== "object" || Array.isArray(branch)) {
      throw new Error(`Each branch in \`${stepName}.branches\` must be an object`);
    }
    if (!("when" in branch)) {
      throw new Error(`Each branch in \`${stepName}.branches\` needs \`when\``);
    }
  }
  return value as WorkflowBranch[];
}

function assertConfig(value: JsonObject): WorkflowConfig {
  const agent = assertAgent(value.agent);
  const steps = value.steps;

  if (!Array.isArray(steps)) {
    throw new Error("`steps` must be a list");
  }

  const names = new Set<string>();
  for (const step of steps) {
    if (!step || typeof step !== "object" || Array.isArray(step)) {
      throw new Error("Each step must be an object");
    }
    const item = step as JsonObject;
    if (typeof item.name !== "string" || item.name.length === 0) {
      throw new Error("Each step needs a non-empty `name`");
    }
    if (names.has(item.name)) {
      throw new Error(`Duplicate step name: ${item.name}`);
    }
    names.add(item.name);
    if (item.verify !== undefined) {
      assertStringArray(item.verify, `${item.name}.verify`);
    }
    assertBranches(item.branches, item.name);
  }

  const config = value as unknown as WorkflowConfig;
  config.agent = agent;
  validateEdges(config, names);
  return config;
}

function validateEdges(config: WorkflowConfig, names: Set<string>): void {
  if (config.start !== undefined && !names.has(config.start)) {
    throw new Error(`Unknown start step: ${config.start}`);
  }
  for (const step of config.steps) {
    if (step.next !== undefined && step.next !== null && !names.has(step.next)) {
      throw new Error(`Step ${step.name} points to unknown next step: ${step.next}`);
    }
    for (const branch of step.branches ?? []) {
      if (branch.next !== undefined && branch.next !== null && !names.has(branch.next)) {
        throw new Error(`Step ${step.name} branch points to unknown next step: ${branch.next}`);
      }
    }
  }
}

function agentDefaults(agent: AgentConfig): Required<Pick<AgentConfig, "type" | "cmd" | "prompt_arg">> {
  const type = agent.type ?? "command";
  if (agent.cmd) {
    return { type, cmd: agent.cmd, prompt_arg: agent.prompt_arg ?? "append" };
  }
  if (type === "codex") {
    return { type, cmd: ["codex", "exec"], prompt_arg: agent.prompt_arg ?? "append" };
  }
  if (type === "adk") {
    return { type, cmd: ["adk", "run"], prompt_arg: agent.prompt_arg ?? "stdin" };
  }
  throw new Error("`agent.cmd` is required when `agent.type` is command");
}

function formatCommand(value: string[] | undefined): string {
  return value?.join(" ") ?? "";
}

function runCommand(
  cmd: string[],
  cwd: string,
  options: { input?: string; env?: Record<string, string> } = {},
): SpawnSyncReturns<string> {
  const [command, ...args] = cmd;
  if (!command) {
    throw new Error("Cannot run an empty command");
  }
  return spawnSync(command, args, {
    cwd,
    input: options.input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...options.env },
  });
}

function runAgent(agent: AgentConfig, prompt: string, root: string): SpawnSyncReturns<string> {
  const defaults = agentDefaults(agent);
  if (defaults.prompt_arg === "stdin") {
    return runCommand(defaults.cmd, root, { input: prompt, env: agent.env });
  }
  return runCommand([...defaults.cmd, prompt], root, { env: agent.env });
}

function renderPrompt(
  root: string,
  step: WorkflowStep,
  attempt: number,
  runCount: number,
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

  parts.push("", `Attempt: ${attempt}`, `Step run count: ${runCount}`);
  return `${parts.join("\n").trim()}\n`;
}

function stepStatus(state: WorkflowState, name: string): string | undefined {
  return state.steps[name]?.status;
}

function stateRunCount(state: WorkflowState, name: string): number {
  return state.steps[name]?.run_count ?? 0;
}

function updateStep(
  state: WorkflowState,
  name: string,
  status: StepStatus | "agent_done",
  attempt: number,
  runCount: number,
  details: JsonObject = {},
): void {
  state.steps[name] = {
    status,
    attempt,
    run_count: runCount,
    updated_at: nowIso(),
    ...details,
  };
  state.updated_at = nowIso();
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

function runStep(
  config: WorkflowConfig,
  root: string,
  statePath: string,
  promptDir: string,
  state: WorkflowState,
  step: WorkflowStep,
  args: CliArgs,
): StepRunResult {
  const previousRunCount = stateRunCount(state, step.name);
  const runCount = previousRunCount + 1;
  const maxRuns = step.max_runs ?? Number.POSITIVE_INFINITY;

  if (runCount > maxRuns) {
    console.log(`step ${step.name}: max_runs reached (${step.max_runs})`);
    return {
      status: "skipped",
      attempt: 0,
      runCount: previousRunCount,
      details: { reason: "max_runs" },
    };
  }

  if (!args.force && stepStatus(state, step.name) === "passed") {
    console.log(`skip ${step.name}: already passed`);
    return {
      status: "passed",
      attempt: state.steps[step.name]?.attempt ?? 0,
      runCount: previousRunCount,
      details: state.steps[step.name] ?? {},
    };
  }

  const maxAttempts = step.retry ?? 1;
  const required = step.required ?? true;
  let previousFeedback: string | undefined;
  let lastResult: StepRunResult = {
    status: "verify_failed",
    attempt: 0,
    runCount,
    details: {},
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    console.log(`step ${step.name}: attempt ${attempt}/${maxAttempts}`);
    const prompt = renderPrompt(root, step, attempt, runCount, previousFeedback);
    const promptPath = resolvePath(promptDir, `${step.name}.run-${runCount}.attempt-${attempt}.md`);
    writeFileSync(promptPath, prompt, "utf8");

    if (args.dryRun) {
      console.log(`dry-run: rendered prompt ${relative(root, promptPath)}`);
    } else {
      const agentResult = runAgent(config.agent, prompt, root);
      const agentStatus = agentResult.status === 0 ? "agent_done" : "agent_failed";
      updateStep(state, step.name, agentStatus, attempt, runCount, {
        prompt: promptPath,
        agent_type: config.agent.type ?? "command",
        agent_returncode: agentResult.status ?? 1,
        agent_stdout: agentResult.stdout?.slice(-4000) ?? "",
        agent_stderr: agentResult.stderr?.slice(-4000) ?? "",
      });
      writeJson(statePath, state);

      if (agentResult.status !== 0) {
        previousFeedback = buildFeedback(agentResult);
        lastResult = {
          status: "agent_failed",
          attempt,
          runCount,
          details: state.steps[step.name],
        };
        continue;
      }
    }

    if (!step.verify) {
      updateStep(state, step.name, "passed", attempt, runCount, { prompt: promptPath });
      writeJson(statePath, state);
      console.log(`step ${step.name}: passed`);
      return {
        status: "passed",
        attempt,
        runCount,
        details: state.steps[step.name],
      };
    }

    const verifyResult = runCommand(step.verify, root);
    const status: StepStatus = verifyResult.status === 0 ? "passed" : "verify_failed";
    updateStep(state, step.name, status, attempt, runCount, {
      prompt: promptPath,
      verify_returncode: verifyResult.status ?? 1,
      verify_stdout: verifyResult.stdout?.slice(-4000) ?? "",
      verify_stderr: verifyResult.stderr?.slice(-4000) ?? "",
    });
    writeJson(statePath, state);

    lastResult = {
      status,
      attempt,
      runCount,
      details: state.steps[step.name],
    };

    if (verifyResult.status === 0) {
      console.log(`step ${step.name}: passed`);
      return lastResult;
    }

    previousFeedback = buildFeedback(verifyResult);
    console.log(`step ${step.name}: verifier failed`);
  }

  if (!required) {
    updateStep(state, step.name, "optional_failed", lastResult.attempt, runCount, {
      ...lastResult.details,
      optional: true,
    });
    writeJson(statePath, state);
    console.log(`step ${step.name}: optional failure, continuing`);
    return {
      status: "optional_failed",
      attempt: lastResult.attempt,
      runCount,
      details: state.steps[step.name],
    };
  }

  console.error(`step ${step.name}: failed after ${maxAttempts} attempt(s)`);
  return lastResult;
}

function branchMatches(branch: WorkflowBranch, result: StepRunResult): boolean {
  const when = branch.when;
  if (typeof when === "string") {
    if (when === "always") {
      return true;
    }
    if (when === "failed") {
      return result.status !== "passed" && result.status !== "skipped";
    }
    return result.status === when;
  }

  const status = when.status;
  if (status) {
    const matchesStatus =
      status === "failed"
        ? result.status !== "passed" && result.status !== "skipped"
        : result.status === status;
    if (!matchesStatus) {
      return false;
    }
  }

  return includesIfSet(result.details.verify_stdout, when.verify_stdout_includes)
    && includesIfSet(result.details.verify_stderr, when.verify_stderr_includes)
    && includesIfSet(result.details.agent_stdout, when.agent_stdout_includes)
    && includesIfSet(result.details.agent_stderr, when.agent_stderr_includes);
}

function includesIfSet(value: unknown, needle?: string): boolean {
  if (needle === undefined) {
    return true;
  }
  return typeof value === "string" && value.includes(needle);
}

function nextStepName(
  step: WorkflowStep,
  result: StepRunResult,
  defaultNext: string | null,
): string | null {
  for (const branch of step.branches ?? []) {
    if (branchMatches(branch, result)) {
      return branch.next ?? null;
    }
  }
  if (step.next !== undefined) {
    return step.next;
  }
  return defaultNext;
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
  const stepsByName = new Map(config.steps.map((step, index) => [step.name, { step, index }]));
  const maxTransitions = config.max_transitions ?? Math.max(config.steps.length * 10, 100);

  mkdirSync(promptDir, { recursive: true });

  let currentName = args.fromStep ?? config.start ?? config.steps[0]?.name;
  if (!currentName) {
    throw new Error("Workflow has no steps");
  }
  if (!stepsByName.has(currentName)) {
    throw new Error(`Unknown start step: ${currentName}`);
  }

  for (let transition = 0; currentName !== null; transition += 1) {
    if (transition >= maxTransitions) {
      throw new Error(`Workflow exceeded max_transitions (${maxTransitions})`);
    }

    const entry = stepsByName.get(currentName);
    if (!entry) {
      throw new Error(`Unknown step: ${currentName}`);
    }

    state.cursor = currentName;
    writeJson(statePath, state);

    const { step, index } = entry;
    const defaultNext = config.steps[index + 1]?.name ?? null;
    const result = runStep(config, root, statePath, promptDir, state, step, args);

    if (result.status !== "passed" && result.status !== "optional_failed" && result.status !== "skipped") {
      console.log(`workflow state: ${statePath}`);
      return 1;
    }

    if (result.status === "skipped" && result.details.reason === "max_runs") {
      currentName = defaultNext;
      continue;
    }

    currentName = nextStepName(step, result, defaultNext);
  }

  state.cursor = null;
  writeJson(statePath, state);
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
