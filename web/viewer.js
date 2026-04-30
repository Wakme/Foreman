const sample = {
  agent: {
    cmd: ["codex", "exec"],
  },
  agents: {
    reviewer: {
      cmd: ["codex", "exec", "--model", "gpt-5"],
    },
  },
  state: ".workflow/state.json",
  prompt_dir: ".workflow/prompts",
  start: "plan",
  max_transitions: 20,
  steps: [
    {
      name: "plan",
      skill: "skills/planner.md",
      prompt: "prompts/plan.md",
      verify: ["bash", "scripts/verify-plan.sh"],
      retry: 2,
      branches: [
        { when: "passed", next: "implement" },
        { when: "failed", next: null },
      ],
    },
    {
      name: "implement",
      skill: "skills/worker.md",
      prompt: "prompts/implement.md",
      verify: ["bash", "scripts/verify-implementation.sh"],
      retry: 3,
      branches: [
        { when: "passed", next: "review" },
        { when: "verify_failed", next: "implement" },
      ],
      max_runs: 3,
    },
    {
      name: "review",
      skill: "skills/reviewer.md",
      prompt: "prompts/review.md",
      verify: {
        type: "agent",
        agent: "reviewer",
        prompt: "prompts/review-article-title.md",
        pass: {
          stdout_includes: "VERDICT: PASS",
        },
      },
      retry: 1,
      next: null,
    },
  ],
};

const input = document.querySelector("#configInput");
const errorBox = document.querySelector("#errorBox");
const graph = document.querySelector("#graph");
const title = document.querySelector("#workflowTitle");
const summary = document.querySelector("#summary");

document.querySelector("#loadSample").addEventListener("click", () => {
  input.value = JSON.stringify(sample, null, 2);
  render();
});

document.querySelector("#renderButton").addEventListener("click", render);

document.querySelector("#fileInput").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) {
    return;
  }
  input.value = await file.text();
  render();
});

input.value = JSON.stringify(sample, null, 2);
render();

function render() {
  errorBox.textContent = "";
  try {
    const config = JSON.parse(input.value);
    const model = normalize(config);
    draw(model);
  } catch (error) {
    graph.innerHTML = "";
    errorBox.textContent = error instanceof Error ? error.message : String(error);
  }
}

function normalize(config) {
  if (!Array.isArray(config.steps) || config.steps.length === 0) {
    throw new Error("Workflow needs a non-empty steps array.");
  }

  const steps = config.steps.map((step, index) => {
    if (!step.name) {
      throw new Error(`Step at index ${index} is missing name.`);
    }
    return {
      ...step,
      index,
      next: step.next === undefined ? config.steps[index + 1]?.name ?? null : step.next,
    };
  });

  const names = new Set(steps.map((step) => step.name));
  for (const step of steps) {
    for (const edge of edgesFor(step)) {
      if (edge.to !== null && !names.has(edge.to)) {
        throw new Error(`Step "${step.name}" points to unknown step "${edge.to}".`);
      }
    }
  }

  return {
    agent: config.agent ?? {},
    agents: config.agents ?? {},
    start: config.start ?? steps[0].name,
    steps,
    edges: steps.flatMap(edgesFor),
  };
}

function edgesFor(step) {
  if (Array.isArray(step.branches) && step.branches.length > 0) {
    return step.branches.map((branch) => ({
      from: step.name,
      to: branch.next ?? null,
      label: labelFor(branch.when),
    }));
  }
  return [{ from: step.name, to: step.next ?? null, label: "next" }];
}

function labelFor(when) {
  if (typeof when === "string") {
    return when;
  }
  if (when?.status) {
    return when.status;
  }
  return "condition";
}

function draw(model) {
  title.textContent = model.start;
  const namedAgents = Object.keys(model.agents ?? {}).length;
  summary.textContent = `${model.steps.length} steps · ${model.edges.filter((edge) => edge.to).length} edges · ${namedAgents + 1} agent profile${namedAgents === 0 ? "" : "s"}`;

  const layout = layoutSteps(model.steps);
  const width = Math.max(860, Math.max(...layout.map((item) => item.x)) + 300);
  const height = Math.max(520, Math.max(...layout.map((item) => item.y)) + 220);
  const positions = new Map(layout.map((item) => [item.step.name, item]));
  const loops = new Set(model.edges.filter((edge) => edge.to === edge.from).map((edge) => edge.from));

  const svgEdges = model.edges
    .filter((edge) => edge.to)
    .map((edge) => edgeSvg(edge, positions))
    .join("");

  const labels = model.edges
    .filter((edge) => edge.to)
    .map((edge) => edgeLabel(edge, positions))
    .join("");

  const nodes = layout
    .map(({ step, x, y }) => nodeHtml(step, x, y, step.name === model.start, loops.has(step.name)))
    .join("");

  graph.innerHTML = `
    <div class="graphInner" style="width:${width}px;height:${height}px">
      <svg class="edges" viewBox="0 0 ${width} ${height}" aria-hidden="true">
        <defs>
          <marker id="arrow" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto" markerUnits="strokeWidth">
            <path d="M0,0 L0,6 L8,3 z" fill="#0f5964"></path>
          </marker>
          <marker id="arrowLoop" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto" markerUnits="strokeWidth">
            <path d="M0,0 L0,6 L8,3 z" fill="#e66c53"></path>
          </marker>
        </defs>
        ${svgEdges}
      </svg>
      ${labels}
      ${nodes}
    </div>
  `;
}

function layoutSteps(steps) {
  const columns = 3;
  const xGap = 280;
  const yGap = 190;
  return steps.map((step, index) => ({
    step,
    x: 36 + (index % columns) * xGap,
    y: 36 + Math.floor(index / columns) * yGap,
  }));
}

function edgeSvg(edge, positions) {
  const from = positions.get(edge.from);
  const to = positions.get(edge.to);
  if (!from || !to) {
    return "";
  }

  const loop = edge.from === edge.to;
  if (loop) {
    const x = from.x + 210;
    const y = from.y + 24;
    return `<path class="edge loop" marker-end="url(#arrowLoop)" d="M ${x} ${y} C ${x + 90} ${y - 70}, ${x + 115} ${y + 95}, ${x + 12} ${y + 82}" />`;
  }

  const x1 = from.x + 230;
  const y1 = from.y + 70;
  const x2 = to.x;
  const y2 = to.y + 70;
  const mid = Math.max(24, Math.abs(x2 - x1) / 2);
  return `<path class="edge" marker-end="url(#arrow)" d="M ${x1} ${y1} C ${x1 + mid} ${y1}, ${x2 - mid} ${y2}, ${x2} ${y2}" />`;
}

function edgeLabel(edge, positions) {
  const from = positions.get(edge.from);
  const to = positions.get(edge.to);
  if (!from || !to) {
    return "";
  }
  const loop = edge.from === edge.to;
  const x = loop ? from.x + 246 : (from.x + to.x + 230) / 2 - 22;
  const y = loop ? from.y + 6 : (from.y + to.y) / 2 + 42;
  return `<div class="edgeLabel" style="left:${x}px;top:${y}px">${escapeHtml(edge.label)}</div>`;
}

function nodeHtml(step, x, y, start, loop) {
  const classes = ["node", start ? "start" : "", loop ? "loop" : ""].filter(Boolean).join(" ");
  return `
    <article class="${classes}" style="left:${x}px;top:${y}px">
      <div class="nodeHeader">
        <div class="nodeName">${escapeHtml(step.name)}</div>
        ${start ? '<span class="badge">start</span>' : ""}
        ${loop ? '<span class="badge">loop</span>' : ""}
      </div>
      <div class="meta">
        <div><strong>agent</strong> ${escapeHtml(step.agent ?? "default")}</div>
        <div><strong>skill</strong> ${escapeHtml(step.skill ?? "none")}</div>
        <div><strong>verify</strong> ${escapeHtml(formatVerify(step.verify))}</div>
        <div><strong>retry</strong> ${escapeHtml(String(step.retry ?? 1))}</div>
        <div><strong>max runs</strong> ${escapeHtml(String(step.max_runs ?? "∞"))}</div>
      </div>
    </article>
  `;
}

function formatVerify(verify) {
  if (!verify) {
    return "none";
  }
  if (Array.isArray(verify)) {
    return verify.join(" ");
  }
  if (verify.type === "agent") {
    return `agent:${verify.agent ?? "default"} · ${verify.prompt}`;
  }
  return "unknown";
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
