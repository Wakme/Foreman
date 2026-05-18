#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve as resolvePath } from "node:path";

type JsonObject = Record<string, unknown>;
type StepStatus = "passed" | "agent_failed" | "verify_failed" | "optional_failed" | "skipped";

interface WorkflowConfig {
  agent?: CodexConfig;
  agents?: Record<string, CodexConfig>;
  vars?: Record<string, string>;
  state?: string;
  prompt_dir?: string;
  start?: string;
  max_transitions?: number;
  steps: WorkflowStep[];
}

interface CodexConfig {
  cmd?: string[];
  env?: Record<string, string>;
}

interface WorkflowStep {
  name: string;
  agent?: string;
  skill?: string;
  prompt?: string;
  prompt_inline?: string;
  verify?: VerifyConfig;
  outputs?: Record<string, string>;
  retry?: number;
  required?: boolean;
  max_runs?: number;
  next?: string | null;
  branches?: WorkflowBranch[];
}

type VerifyConfig = string[] | AgentVerifierConfig;

interface AgentVerifierConfig {
  type: "agent";
  agent?: string;
  skill?: string;
  prompt: string;
  pass?: AgentVerifierPass;
}

interface AgentVerifierPass {
  stdout_includes?: string;
  stdout_excludes?: string;
  stderr_includes?: string;
  stderr_excludes?: string;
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

interface VerifierExecution {
  passed: boolean;
  feedback: string;
  details: JsonObject;
}

interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface CliArgs {
  configPath: string;
  dryRun: boolean;
  force: boolean;
  fromStep?: string;
  vars: Record<string, string>;
}

interface RenderContext {
  vars: Record<string, string>;
  steps: Record<string, StepState>;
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

function assertStepOutputs(value: unknown, field: string): Record<string, string> | undefined {
  const outputs = assertStringRecord(value, field);
  if (!outputs) {
    return undefined;
  }
  for (const [key, pattern] of Object.entries(outputs)) {
    try {
      new RegExp(pattern, "m");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`\`${field}.${key}\` is not a valid regex: ${message}`);
    }
  }
  return outputs;
}

function assertCodexConfig(value: unknown): CodexConfig | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("`agent` must be an object");
  }
  const agent = value as JsonObject;
  if (agent.type !== undefined) {
    throw new Error("`agent.type` is not supported. Foreman only runs Codex CLI.");
  }
  if (agent.cmd !== undefined) {
    assertStringArray(agent.cmd, "agent.cmd");
  }
  if (agent.prompt_arg !== undefined) {
    throw new Error("`agent.prompt_arg` is not supported. Foreman passes prompts as the final Codex CLI argument.");
  }
  assertStringRecord(agent.env, "agent.env");
  return agent as unknown as CodexConfig;
}

function assertCodexProfiles(value: unknown, field: string): Record<string, CodexConfig> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`\`${field}\` must be an object`);
  }
  const profiles: Record<string, CodexConfig> = {};
  for (const [name, item] of Object.entries(value)) {
    const profile = assertCodexConfig(item);
    if (!profile) {
      throw new Error(`\`${field}.${name}\` must be an object`);
    }
    profiles[name] = profile;
  }
  return profiles;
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

function assertAgentVerifierPass(value: unknown, field: string): AgentVerifierPass | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`\`${field}\` must be an object`);
  }
  const pass = value as JsonObject;
  const stringFields = [
    "stdout_includes",
    "stdout_excludes",
    "stderr_includes",
    "stderr_excludes",
  ] as const;
  for (const key of stringFields) {
    const item = pass[key];
    if (item !== undefined && typeof item !== "string") {
      throw new Error(`\`${field}.${key}\` must be a string`);
    }
  }
  return pass as AgentVerifierPass;
}

function assertVerify(value: unknown, stepName: string): VerifyConfig {
  if (Array.isArray(value)) {
    return assertStringArray(value, `${stepName}.verify`);
  }
  if (!value || typeof value !== "object") {
    throw new Error(`\`${stepName}.verify\` must be a string list or object`);
  }
  const verify = value as JsonObject;
  if (verify.type !== "agent") {
    throw new Error(`\`${stepName}.verify.type\` must be \`agent\``);
  }
  if (verify.agent !== undefined && typeof verify.agent !== "string") {
    throw new Error(`\`${stepName}.verify.agent\` must be a string`);
  }
  if (verify.skill !== undefined && typeof verify.skill !== "string") {
    throw new Error(`\`${stepName}.verify.skill\` must be a string`);
  }
  if (typeof verify.prompt !== "string" || verify.prompt.length === 0) {
    throw new Error(`\`${stepName}.verify.prompt\` must be a non-empty string`);
  }
  const pass = assertAgentVerifierPass(verify.pass, `${stepName}.verify.pass`);
  return {
    type: "agent",
    agent: verify.agent as string | undefined,
    skill: verify.skill as string | undefined,
    prompt: verify.prompt,
    pass,
  };
}

function assertConfig(value: JsonObject): WorkflowConfig {
  const agent = assertCodexConfig(value.agent);
  const agents = assertCodexProfiles(value.agents, "agents");
  const vars = assertStringRecord(value.vars, "vars");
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
    if (item.agent !== undefined && typeof item.agent !== "string") {
      throw new Error(`\`${item.name}.agent\` must be a string`);
    }
    if (item.prompt !== undefined && typeof item.prompt !== "string") {
      throw new Error(`\`${item.name}.prompt\` must be a string`);
    }
    if (item.prompt_inline !== undefined && typeof item.prompt_inline !== "string") {
      throw new Error(`\`${item.name}.prompt_inline\` must be a string`);
    }
    if (item.prompt !== undefined && item.prompt_inline !== undefined) {
      throw new Error(`\`${item.name}\` cannot define both \`prompt\` and \`prompt_inline\``);
    }
    assertStepOutputs(item.outputs, `${item.name}.outputs`);
    if (item.verify !== undefined) {
      item.verify = assertVerify(item.verify, item.name);
    }
    assertBranches(item.branches, item.name);
  }

  const config = value as unknown as WorkflowConfig;
  if (agent) {
    config.agent = agent;
  }
  if (agents) {
    config.agents = agents;
  }
  if (vars) {
    config.vars = vars;
  }
  return config;
}

function validateResolvedConfig(config: WorkflowConfig): void {
  const names = new Set<string>();
  for (const step of config.steps) {
    if (names.has(step.name)) {
      throw new Error(`Duplicate step name: ${step.name}`);
    }
    names.add(step.name);
  }
  validateEdges(config, names);
  validateAgentRefs(config);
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

function validateAgentRefs(config: WorkflowConfig): void {
  const agentNames = new Set(Object.keys(config.agents ?? {}));
  for (const step of config.steps) {
    if (step.agent && !agentNames.has(step.agent)) {
      throw new Error(`Step ${step.name} uses unknown agent profile: ${step.agent}`);
    }
    if (isAgentVerifier(step.verify) && step.verify.agent && !agentNames.has(step.verify.agent)) {
      throw new Error(`Step ${step.name} verify uses unknown agent profile: ${step.verify.agent}`);
    }
  }
}

function codexCommand(agent?: CodexConfig): string[] {
  return agent?.cmd ?? ["codex", "exec"];
}

function isAgentVerifier(verify: VerifyConfig | undefined): verify is AgentVerifierConfig {
  return !!verify && !Array.isArray(verify);
}

function resolveAgentProfile(
  config: WorkflowConfig,
  agentName: string | undefined,
  field: string,
): { name: string; config?: CodexConfig } {
  if (!agentName) {
    return { name: "default", config: config.agent };
  }
  const profile = config.agents?.[agentName];
  if (!profile) {
    throw new Error(`Unknown agent profile for ${field}: ${agentName}`);
  }
  return { name: agentName, config: profile };
}

function formatCommand(value: string[] | undefined): string {
  return value?.join(" ") ?? "";
}

function sliceTail(value: string, length = 4000): string {
  return value.slice(-length);
}

function logFilePath(promptDir: string, stepName: string, runCount: number, attempt: number, phase: string, stream: "stdout" | "stderr"): string {
  return resolvePath(promptDir, "logs", `${stepName}.run-${runCount}.attempt-${attempt}.${phase}.${stream}.log`);
}

function resolveWorkflowVars(
  defaults: Record<string, string> | undefined,
  cliVars: Record<string, string>,
): Record<string, string> {
  const vars = { ...(defaults ?? {}) };
  for (const key of Object.keys(vars)) {
    const envValue = process.env[key];
    if (envValue !== undefined) {
      vars[key] = envValue;
    }
  }
  return { ...vars, ...cliVars };
}

function resolveTemplateExpression(
  expression: string,
  context: RenderContext,
  options: { allowDeferredStepOutputs: boolean; source: string },
): string {
  if (expression.startsWith("steps.")) {
    if (options.allowDeferredStepOutputs) {
      return `{{${expression}}}`;
    }

    const parts = expression.split(".");
    if (parts.length < 4 || parts[0] !== "steps" || parts[2] !== "outputs") {
      throw new Error(`Unsupported template reference \`{{${expression}}}\` in ${options.source}`);
    }
    const stepName = parts[1];
    const outputKey = parts.slice(3).join(".");
    const stepState = context.steps[stepName];
    const outputs = stepState?.outputs;
    if (!outputs || typeof outputs !== "object" || Array.isArray(outputs)) {
      throw new Error(`Step output not available for \`{{${expression}}}\` in ${options.source}`);
    }
    const value = (outputs as Record<string, unknown>)[outputKey];
    if (typeof value !== "string") {
      throw new Error(`Step output not available for \`{{${expression}}}\` in ${options.source}`);
    }
    return value;
  }

  const value = context.vars[expression];
  if (value === undefined) {
    throw new Error(`Unknown template variable \`{{${expression}}}\` in ${options.source}`);
  }
  return value;
}

function interpolateTemplate(
  value: string,
  context: RenderContext,
  options: { allowDeferredStepOutputs: boolean; source: string },
): string {
  return value.replace(/{{\s*([^{}]+?)\s*}}/g, (_match, expression: string) =>
    resolveTemplateExpression(expression, context, options),
  );
}

function interpolateOptionalTemplate(
  value: string | undefined,
  context: RenderContext,
  options: { allowDeferredStepOutputs: boolean; source: string },
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return interpolateTemplate(value, context, options);
}

function interpolateVerify(
  verify: VerifyConfig | undefined,
  context: RenderContext,
  allowDeferredStepOutputs: boolean,
  stepName: string,
): VerifyConfig | undefined {
  if (!verify) {
    return undefined;
  }
  if (Array.isArray(verify)) {
    return verify.map((part, index) => interpolateTemplate(part, context, {
      allowDeferredStepOutputs,
      source: `${stepName}.verify[${index}]`,
    }));
  }
  return {
    ...verify,
    skill: interpolateOptionalTemplate(verify.skill, context, {
      allowDeferredStepOutputs,
      source: `${stepName}.verify.skill`,
    }),
    prompt: interpolateTemplate(verify.prompt, context, {
      allowDeferredStepOutputs,
      source: `${stepName}.verify.prompt`,
    }),
  };
}

function interpolateConfigVariables(config: WorkflowConfig, vars: Record<string, string>): WorkflowConfig {
  const context: RenderContext = { vars, steps: {} };
  return {
    ...config,
    vars,
    state: interpolateOptionalTemplate(config.state, context, {
      allowDeferredStepOutputs: true,
      source: "state",
    }),
    prompt_dir: interpolateOptionalTemplate(config.prompt_dir, context, {
      allowDeferredStepOutputs: true,
      source: "prompt_dir",
    }),
    start: interpolateOptionalTemplate(config.start, context, {
      allowDeferredStepOutputs: true,
      source: "start",
    }),
    steps: config.steps.map((step) => ({
      ...step,
      name: interpolateTemplate(step.name, context, {
        allowDeferredStepOutputs: true,
        source: `${step.name}.name`,
      }),
      skill: interpolateOptionalTemplate(step.skill, context, {
        allowDeferredStepOutputs: true,
        source: `${step.name}.skill`,
      }),
      prompt: interpolateOptionalTemplate(step.prompt, context, {
        allowDeferredStepOutputs: true,
        source: `${step.name}.prompt`,
      }),
      prompt_inline: interpolateOptionalTemplate(step.prompt_inline, context, {
        allowDeferredStepOutputs: true,
        source: `${step.name}.prompt_inline`,
      }),
      verify: interpolateVerify(step.verify, context, true, step.name),
      next: interpolateOptionalTemplate(step.next ?? undefined, context, {
        allowDeferredStepOutputs: true,
        source: `${step.name}.next`,
      }) ?? step.next ?? undefined,
      branches: step.branches?.map((branch, index) => ({
        ...branch,
        next: interpolateOptionalTemplate(branch.next ?? undefined, context, {
          allowDeferredStepOutputs: true,
          source: `${step.name}.branches[${index}].next`,
        }) ?? branch.next ?? undefined,
      })),
    })),
  };
}

function resolveStepPromptText(root: string, step: WorkflowStep, context: RenderContext): string {
  if (step.prompt_inline) {
    return interpolateTemplate(step.prompt_inline, context, {
      allowDeferredStepOutputs: false,
      source: `${step.name}.prompt_inline`,
    });
  }
  const promptPath = interpolateOptionalTemplate(step.prompt, context, {
    allowDeferredStepOutputs: false,
    source: `${step.name}.prompt`,
  });
  return readText(resolveFrom(root, promptPath));
}

function resolveStepSkillText(root: string, step: WorkflowStep, context: RenderContext): string {
  const skillPath = interpolateOptionalTemplate(step.skill, context, {
    allowDeferredStepOutputs: false,
    source: `${step.name}.skill`,
  });
  return readText(resolveFrom(root, skillPath));
}

function resolveStepVerify(step: WorkflowStep, context: RenderContext): VerifyConfig | undefined {
  return interpolateVerify(step.verify, context, false, step.name);
}

function extractStepOutputs(step: WorkflowStep, stdout: string): Record<string, string> | undefined {
  if (!step.outputs || Object.keys(step.outputs).length === 0) {
    return undefined;
  }
  const extracted: Record<string, string> = {};
  for (const [key, pattern] of Object.entries(step.outputs)) {
    const match = new RegExp(pattern, "m").exec(stdout);
    if (!match) {
      throw new Error(`Step ${step.name} did not emit output \`${key}\` matching /${pattern}/m`);
    }
    const value = match[1];
    if (value === undefined) {
      throw new Error(`Step ${step.name} output pattern \`${key}\` needs a capture group`);
    }
    extracted[key] = value.trim();
  }
  return extracted;
}

function agentVerifierPassRule(verify: AgentVerifierConfig): AgentVerifierPass {
  return verify.pass ?? { stdout_includes: "VERDICT: PASS" };
}

function describeAgentVerifierPassRule(verify: AgentVerifierConfig): string {
  const pass = agentVerifierPassRule(verify);
  const clauses: string[] = [];
  if (pass.stdout_includes) {
    clauses.push(`stdout includes \`${pass.stdout_includes}\``);
  }
  if (pass.stdout_excludes) {
    clauses.push(`stdout does not include \`${pass.stdout_excludes}\``);
  }
  if (pass.stderr_includes) {
    clauses.push(`stderr includes \`${pass.stderr_includes}\``);
  }
  if (pass.stderr_excludes) {
    clauses.push(`stderr does not include \`${pass.stderr_excludes}\``);
  }
  return clauses.join(" and ") || "the configured pass rule";
}

async function runCommand(
  cmd: string[],
  cwd: string,
  options: {
    input?: string;
    env?: Record<string, string>;
    stdoutPath?: string;
    stderrPath?: string;
    streamOutput?: boolean;
  } = {},
): Promise<CommandResult> {
  const [command, ...args] = cmd;
  if (!command) {
    throw new Error("Cannot run an empty command");
  }

  if (options.stdoutPath) {
    mkdirSync(dirname(options.stdoutPath), { recursive: true });
  }
  if (options.stderrPath) {
    mkdirSync(dirname(options.stderrPath), { recursive: true });
  }

  const stdoutFile = options.stdoutPath ? createWriteStream(options.stdoutPath, { encoding: "utf8" }) : undefined;
  const stderrFile = options.stderrPath ? createWriteStream(options.stderrPath, { encoding: "utf8" }) : undefined;

  return await new Promise<CommandResult>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finalize = (result: CommandResult) => {
      if (settled) {
        return;
      }
      settled = true;
      stdoutFile?.end();
      stderrFile?.end();
      resolve(result);
    };

    const fail = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      stdoutFile?.end();
      stderrFile?.end();
      reject(error);
    };

    child.on("error", fail);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stdout += text;
      stdoutFile?.write(text);
      if (options.streamOutput) {
        process.stdout.write(text);
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderr += text;
      stderrFile?.write(text);
      if (options.streamOutput) {
        process.stderr.write(text);
      }
    });

    child.on("close", (status) => {
      finalize({ status, stdout, stderr });
    });

    if (options.input) {
      child.stdin?.write(options.input, "utf8");
    }
    child.stdin?.end();
  });
}

function logCommandStart(
  label: string,
  cmd: string[],
  root: string,
  stdoutPath: string,
  stderrPath: string,
  displayCmd = cmd,
): void {
  console.log(`${label}: ${formatCommand(displayCmd)}`);
  console.log(`${label}: cwd ${root}`);
  console.log(`${label}: stdout log ${stdoutPath}`);
  console.log(`${label}: stderr log ${stderrPath}`);
}

async function runCodex(
  agent: CodexConfig | undefined,
  prompt: string,
  root: string,
  stdoutPath: string,
  stderrPath: string,
  label: string,
): Promise<CommandResult> {
  const cmd = [...codexCommand(agent), prompt];
  logCommandStart(label, cmd, root, stdoutPath, stderrPath, [...codexCommand(agent), "<prompt>"]);
  return await runCommand(cmd, root, {
    env: agent?.env,
    stdoutPath,
    stderrPath,
    streamOutput: true,
  });
}

function renderPrompt(
  root: string,
  step: WorkflowStep,
  context: RenderContext,
  attempt: number,
  runCount: number,
  previousFeedback?: string,
): string {
  const skillText = resolveStepSkillText(root, step, context);
  const promptText = resolveStepPromptText(root, step, context);
  const verify = resolveStepVerify(step, context);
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

  if (verify) {
    const completionStandard = Array.isArray(verify)
      ? `After your changes, the workflow will run: \`${formatCommand(verify)}\`.`
      : `After your changes, the workflow will ask verifier agent \`${verify.agent ?? "default"}\` to review the result using \`${verify.prompt}\`.`;
    parts.push(
      "",
      "## Completion Standard",
      completionStandard,
      "The step is complete only when that verifier passes.",
    );
    if (isAgentVerifier(verify)) {
      parts.push(`Verifier pass rule: ${describeAgentVerifierPassRule(verify)}.`);
    }
  }

  parts.push("", `Attempt: ${attempt}`, `Step run count: ${runCount}`);
  return `${parts.join("\n").trim()}\n`;
}

function renderVerifierPrompt(
  root: string,
  step: WorkflowStep,
  context: RenderContext,
  verify: AgentVerifierConfig,
  attempt: number,
  runCount: number,
): string {
  const stepSkillText = resolveStepSkillText(root, step, context);
  const stepPromptText = resolveStepPromptText(root, step, context);
  const verifierSkillText = readText(resolveFrom(root, verify.skill));
  const verifierPromptText = readText(resolveFrom(root, verify.prompt));
  const parts = [
    `# Workflow Verifier: ${step.name}`,
    "",
    "You are verifying one step in a larger workflow.",
    "Inspect the current repository state and decide whether the step satisfies its requirements.",
    "Do not make code changes.",
  ];

  if (stepSkillText) {
    parts.push("", "## Step Skill", stepSkillText);
  }

  if (stepPromptText) {
    parts.push("", "## Step Prompt", stepPromptText);
  }

  if (verifierSkillText) {
    parts.push("", "## Verifier Skill", verifierSkillText);
  }

  if (verifierPromptText) {
    parts.push("", "## Verifier Prompt", verifierPromptText);
  }

  parts.push(
    "",
    "## Pass Rule",
    `Your response is considered a pass only when ${describeAgentVerifierPassRule(verify)}.`,
    "When the step fails, explain the concrete issues you found.",
    "",
    `Attempt: ${attempt}`,
    `Step run count: ${runCount}`,
  );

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

function buildFeedback(result: CommandResult): string {
  const chunks: string[] = [];
  if (result.stdout?.trim()) {
    chunks.push(`STDOUT:\n${result.stdout.trim()}`);
  }
  if (result.stderr?.trim()) {
    chunks.push(`STDERR:\n${result.stderr.trim()}`);
  }
  return chunks.join("\n\n") || `Command exited with code ${result.status ?? 1}.`;
}

function agentVerifierPassed(result: CommandResult, verify: AgentVerifierConfig): boolean {
  const pass = agentVerifierPassRule(verify);
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  if (pass.stdout_includes && !stdout.includes(pass.stdout_includes)) {
    return false;
  }
  if (pass.stdout_excludes && stdout.includes(pass.stdout_excludes)) {
    return false;
  }
  if (pass.stderr_includes && !stderr.includes(pass.stderr_includes)) {
    return false;
  }
  if (pass.stderr_excludes && stderr.includes(pass.stderr_excludes)) {
    return false;
  }
  return true;
}

async function runVerifier(
  config: WorkflowConfig,
  root: string,
  promptDir: string,
  step: WorkflowStep,
  context: RenderContext,
  attempt: number,
  runCount: number,
): Promise<VerifierExecution> {
  const verify = resolveStepVerify(step, context);
  if (!verify) {
    throw new Error(`Step ${step.name} has no verifier`);
  }
  const verifyStdoutPath = logFilePath(promptDir, step.name, runCount, attempt, "verify", "stdout");
  const verifyStderrPath = logFilePath(promptDir, step.name, runCount, attempt, "verify", "stderr");

  if (Array.isArray(verify)) {
    logCommandStart(`verify ${step.name}`, verify, root, verifyStdoutPath, verifyStderrPath);
    const result = await runCommand(verify, root, {
      stdoutPath: verifyStdoutPath,
      stderrPath: verifyStderrPath,
      streamOutput: true,
    });
    return {
      passed: result.status === 0,
      feedback: buildFeedback(result),
      details: {
        verify_type: "command",
        verify_cmd: verify,
        verify_returncode: result.status ?? 1,
        verify_stdout: sliceTail(result.stdout),
        verify_stderr: sliceTail(result.stderr),
        verify_stdout_log: verifyStdoutPath,
        verify_stderr_log: verifyStderrPath,
      },
    };
  }

  const verifierProfile = resolveAgentProfile(config, verify.agent, `${step.name}.verify.agent`);
  const verifierPrompt = renderVerifierPrompt(root, step, context, verify, attempt, runCount);
  const verifierPromptPath = resolvePath(promptDir, `${step.name}.run-${runCount}.attempt-${attempt}.verify.md`);
  writeFileSync(verifierPromptPath, verifierPrompt, "utf8");

  const result = await runCodex(
    verifierProfile.config,
    verifierPrompt,
    root,
    verifyStdoutPath,
    verifyStderrPath,
    `verify ${step.name}`,
  );
  const passed = result.status === 0 && agentVerifierPassed(result, verify);
  const feedback = passed
    ? buildFeedback(result)
    : [
        `Verifier pass rule not satisfied: ${describeAgentVerifierPassRule(verify)}.`,
        buildFeedback(result),
      ].join("\n\n");

  return {
    passed,
    feedback,
    details: {
      verify_type: "agent",
      verify_agent: verifierProfile.name,
      verify_agent_cmd: codexCommand(verifierProfile.config),
      verify_prompt: verifierPromptPath,
      verify_pass_rule: agentVerifierPassRule(verify),
      verify_returncode: result.status ?? 1,
      verify_stdout: sliceTail(result.stdout),
      verify_stderr: sliceTail(result.stderr),
      verify_stdout_log: verifyStdoutPath,
      verify_stderr_log: verifyStderrPath,
    },
  };
}

function parseArgs(argv: string[]): CliArgs {
  const args = [...argv];
  const configPath = args.shift();
  if (!configPath) {
    throw new Error("Usage: node workflow.ts <config> [--dry-run] [--force] [--from <step>] [--var NAME=value]");
  }

  const parsed: CliArgs = {
    configPath,
    dryRun: false,
    force: false,
    vars: {},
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
    } else if (arg === "--var") {
      const assignment = args.shift();
      if (!assignment || !assignment.includes("=")) {
        throw new Error("`--var` needs NAME=value");
      }
      const [name, ...rest] = assignment.split("=");
      if (!name) {
        throw new Error("`--var` needs NAME=value");
      }
      parsed.vars[name] = rest.join("=");
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return parsed;
}

async function runStep(
  config: WorkflowConfig,
  root: string,
  statePath: string,
  promptDir: string,
  state: WorkflowState,
  step: WorkflowStep,
  args: CliArgs,
): Promise<StepRunResult> {
  const context: RenderContext = {
    vars: config.vars ?? {},
    steps: state.steps,
  };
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
    const prompt = renderPrompt(root, step, context, attempt, runCount, previousFeedback);
    const promptPath = resolvePath(promptDir, `${step.name}.run-${runCount}.attempt-${attempt}.md`);
    writeFileSync(promptPath, prompt, "utf8");

    if (args.dryRun) {
      console.log(`dry-run: rendered prompt ${relative(root, promptPath)}`);
    } else {
      const executionAgent = resolveAgentProfile(config, step.agent, `${step.name}.agent`);
      const agentStdoutPath = logFilePath(promptDir, step.name, runCount, attempt, "agent", "stdout");
      const agentStderrPath = logFilePath(promptDir, step.name, runCount, attempt, "agent", "stderr");
      const agentResult = await runCodex(
        executionAgent.config,
        prompt,
        root,
        agentStdoutPath,
        agentStderrPath,
        `agent ${step.name}`,
      );
      let extractedOutputs: Record<string, string> | undefined;
      let outputError: string | undefined;
      if (agentResult.status === 0) {
        try {
          extractedOutputs = extractStepOutputs(step, agentResult.stdout);
        } catch (error) {
          outputError = error instanceof Error ? error.message : String(error);
        }
      }
      const agentStatus = agentResult.status === 0 && !outputError ? "agent_done" : "agent_failed";
      updateStep(state, step.name, agentStatus, attempt, runCount, {
        prompt: promptPath,
        agent_type: "codex",
        agent_profile: executionAgent.name,
        agent_cmd: codexCommand(executionAgent.config),
        agent_returncode: agentResult.status ?? 1,
        agent_stdout: sliceTail(agentResult.stdout),
        agent_stderr: sliceTail(agentResult.stderr),
        agent_stdout_log: agentStdoutPath,
        agent_stderr_log: agentStderrPath,
        ...(extractedOutputs ? { outputs: extractedOutputs } : {}),
        ...(outputError ? { output_error: outputError } : {}),
      });
      writeJson(statePath, state);

      if (agentResult.status !== 0 || outputError) {
        previousFeedback = outputError ? `${buildFeedback(agentResult)}\n\n${outputError}`.trim() : buildFeedback(agentResult);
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
      updateStep(state, step.name, "passed", attempt, runCount, {
        ...state.steps[step.name],
        prompt: promptPath,
      });
      writeJson(statePath, state);
      console.log(`step ${step.name}: passed`);
      return {
        status: "passed",
        attempt,
        runCount,
        details: state.steps[step.name],
      };
    }

    if (args.dryRun) {
      const dryRunDetails: JsonObject = {
        ...state.steps[step.name],
        prompt: promptPath,
        dry_run: true,
      };
      const verify = resolveStepVerify(step, context);
      if (Array.isArray(verify)) {
        console.log(`dry-run: skipped verifier ${formatCommand(verify)}`);
        dryRunDetails.verify_type = "command";
        dryRunDetails.verify_cmd = verify;
      } else {
        if (!verify) {
          throw new Error(`Step ${step.name} has no verifier`);
        }
        const verifierProfile = resolveAgentProfile(config, verify.agent, `${step.name}.verify.agent`);
        const verifierPrompt = renderVerifierPrompt(root, step, context, verify, attempt, runCount);
        const verifierPromptPath = resolvePath(promptDir, `${step.name}.run-${runCount}.attempt-${attempt}.verify.md`);
        writeFileSync(verifierPromptPath, verifierPrompt, "utf8");
        console.log(`dry-run: rendered verifier prompt ${relative(root, verifierPromptPath)}`);
        dryRunDetails.verify_type = "agent";
        dryRunDetails.verify_agent = verifierProfile.name;
        dryRunDetails.verify_agent_cmd = codexCommand(verifierProfile.config);
        dryRunDetails.verify_prompt = verifierPromptPath;
        dryRunDetails.verify_pass_rule = agentVerifierPassRule(verify);
      }
      updateStep(state, step.name, "passed", attempt, runCount, dryRunDetails);
      writeJson(statePath, state);
      console.log(`step ${step.name}: passed (dry-run)`);
      return {
        status: "passed",
        attempt,
        runCount,
        details: state.steps[step.name],
      };
    }

    const verifier = await runVerifier(config, root, promptDir, step, context, attempt, runCount);
    const status: StepStatus = verifier.passed ? "passed" : "verify_failed";
    updateStep(state, step.name, status, attempt, runCount, {
      ...state.steps[step.name],
      prompt: promptPath,
      ...verifier.details,
    });
    writeJson(statePath, state);

    lastResult = {
      status,
      attempt,
      runCount,
      details: state.steps[step.name],
    };

    if (verifier.passed) {
      console.log(`step ${step.name}: passed`);
      return lastResult;
    }

    previousFeedback = verifier.feedback;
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

async function runWorkflow(args: CliArgs): Promise<number> {
  const configPath = resolvePath(args.configPath);
  const root = dirname(configPath);
  const baseConfig = assertConfig(loadJson<JsonObject>(configPath));
  const config = interpolateConfigVariables(baseConfig, resolveWorkflowVars(baseConfig.vars, args.vars));
  validateResolvedConfig(config);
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
    const result = await runStep(config, root, statePath, promptDir, state, step, args);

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

async function main(): Promise<void> {
  try {
    process.exitCode = await runWorkflow(parseArgs(process.argv.slice(2)));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`workflow error: ${message}`);
    process.exitCode = 2;
  }
}

await main();
