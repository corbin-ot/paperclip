import { readFileSync } from "node:fs";
import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

export const pluginId = "paperclipai.plugin-goal-loop";
const steward = readFileSync(new URL("../skills/steward/SKILL.md", import.meta.url), "utf8");
const description = "Choose how to resolve reported bugs within explicit evidence, budget and review gates.";
const text = (description: string, maxLength: number) => ({ type: "string", description, minLength: 1, maxLength });

export const startWork = {
  name: "start_work",
  displayName: "Start goal work",
  description: "Start one worker task within this goal run's budget and allowed models.",
  parametersSchema: {
    type: "object", additionalProperties: false, required: ["goalId", "bugId", "key", "title", "instructions"],
    properties: {
      goalId: text("Goal ID from the assigned task", 36),
      bugId: text("Reported bug ID from the assigned task", 36),
      key: text("Stable request key. Reuse it on retry.", 80),
      title: text("Worker task title", 150),
      instructions: text("Outcome and constraints for this piece of work", 6000),
      model: text("Optional operator-allowed worker model", 120),
    },
  },
} satisfies NonNullable<PaperclipPluginManifestV1["tools"]>[number];

export const recordEvidence = {
  name: "record_evidence",
  displayName: "Record goal evidence",
  description: "Record a decision, a test or review with a reference, or the steward's verdict.",
  parametersSchema: {
    type: "object", additionalProperties: false, required: ["goalId", "bugId", "key", "kind", "text"],
    properties: {
      goalId: text("Goal ID from the assigned task", 36),
      bugId: text("Reported bug ID from the assigned task", 36),
      key: text("Stable entry key. Reuse it on retry.", 80),
      kind: { type: "string", enum: ["decision", "observation", "regression_failed", "regression_passed", "peer_review", "fixed", "not_a_bug", "blocked"] },
      text: text("Decision, evidence, or reason", 4000),
      reference: text("Artifact, test transcript, run or patch reference", 500),
      revision: text("Candidate revision or stable patch identifier", 160),
    },
  },
} satisfies NonNullable<PaperclipPluginManifestV1["tools"]>[number];

const manifest: PaperclipPluginManifestV1 = {
  id: pluginId,
  apiVersion: 1,
  version: "0.1.0",
  displayName: "Goal Loop",
  description,
  author: "Paperclip",
  categories: ["automation", "ui"],
  capabilities: [
    "events.subscribe", "goals.read", "projects.read", "issues.read", "issues.create", "issues.update",
    "issues.wakeup", "issues.orchestration.read", "agents.read", "agents.managed", "projects.managed",
    "skills.managed", "agent.tools.register", "database.namespace.migrate", "database.namespace.read",
    "database.namespace.write", "ui.detailTab.register", "ui.page.register", "ui.sidebar.register",
  ],
  entrypoints: { worker: "./dist/worker.js", ui: "./dist/ui" },
  database: { namespaceSlug: "goal_loop", migrationsDir: "migrations" },
  agents: [
    {
      agentKey: "steward", displayName: "Goal steward", role: "general", status: "paused",
      adapterType: "codex_local", budgetMonthlyCents: 0,
      instructions: { entryFile: "AGENTS.md", content: steward },
    },
    {
      agentKey: "worker", displayName: "Goal worker", role: "engineer", status: "paused",
      adapterType: "codex_local", budgetMonthlyCents: 0,
      instructions: { entryFile: "AGENTS.md", content: "Work only on the assigned goal task within its authority. Record your evidence in the task and with record_evidence, then close your assigned worker task when the work is complete. Do not merge or deploy." },
    },
  ],
  projects: [{ projectKey: "goal-runs", displayName: "Goal runs", status: "in_progress", description }],
  skills: [{ skillKey: "steward", displayName: "Steward bug outcomes", slug: "steward-bug-outcomes", description, markdown: steward }],
  tools: [startWork, recordEvidence],
  ui: { slots: [
    { type: "detailTab", id: "goal-runs", displayName: "Goal runs", exportName: "GoalRuns", entityTypes: ["goal"] },
    { type: "page", id: "goal-loop-page", displayName: "Goal runs", exportName: "GoalRunsPage", routePath: "goal-runs" },
    { type: "sidebar", id: "goal-loop-sidebar", displayName: "Goal runs", exportName: "GoalRunsLink" },
  ] },
};

export default manifest;
