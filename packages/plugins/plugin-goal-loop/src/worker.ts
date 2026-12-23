import { definePlugin, runWorker, type PluginContext, type PluginIssueOrchestrationSummary, type ToolRunContext } from "@paperclipai/plugin-sdk";
import { pluginId, recordEvidence, startWork } from "./manifest.js";
import { openLedger, type Entry, type GoalKey, type Run, type RunKey, type Settings } from "./ledger.js";
import { boundedInt, capReason, gateReason, latestCompletion, terminalStatuses, text, uuid } from "./policy.js";

const originKind = `plugin:${pluginId}`;
const events = ["issue.created", "issue.updated", "agent.run.finished", "agent.run.failed", "agent.run.cancelled", "budget.incident.opened"] as const;
const evidenceKinds = new Set(["decision", "observation", "regression_failed", "regression_passed", "peer_review", "fixed", "not_a_bug", "blocked"]);
const filingStatuses = ["backlog", "todo", "in_progress", "in_review", "blocked"] as const;
const goalToken = (key: GoalKey) => `${key.company_id}:${key.goal_id}`;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const asParams = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Parameters required");
  return Object.fromEntries(Object.entries(value));
};

export function registerGoalLoop(ctx: PluginContext) {
  const ledger = openLedger(ctx.db);
  const tails = new Map<string, Promise<unknown>>();

  function serialize<T>(key: GoalKey, operation: () => Promise<T>): Promise<T> {
    const token = goalToken(key);
    const next = (tails.get(token) ?? Promise.resolve()).then(operation, operation);
    tails.set(token, next);
    const release = () => { if (tails.get(token) === next) tails.delete(token); };
    void next.then(release, release);
    return next;
  }

  async function assertGoal(key: GoalKey) {
    const goal = await ctx.goals.get(key.goal_id, key.company_id);
    if (!goal || goal.companyId !== key.company_id) throw new Error("Goal is not available in this company");
    return goal;
  }

  async function assertEnabled(key: GoalKey) {
    const settings = await ledger.getSettings(key);
    if (!settings?.enabled || (await assertGoal(key)).status !== "active") throw new Error("Goal loop is not active");
    return settings;
  }

  async function ensureIssue(settings: Settings, run: Run, work?: Entry) {
    const rootOrigin = `${run.goal_id}:${run.bug_id}`;
    const originId = work ? `${rootOrigin}:${work.event_key}` : rootOrigin;
    const existing = (await ctx.issues.list({ companyId: run.company_id, originKind, originId, includePluginOperations: true, limit: 1 }))[0];
    if (existing) return existing;
    if (work && !run.issue_id) throw new Error("Goal run task is not ready");
    const base = `Goal ID: ${run.goal_id}\nBug ID: ${run.bug_id}\nSource bug: ${run.bug_id}\nDone test: ${run.done_test}\nCap: ${run.cap_cents} cents, ${run.cap_attempts} attempts, ${run.cap_minutes} minutes.`;
    const task = await ctx.issues.create({
      companyId: run.company_id, projectId: settings.runs_project_id, goalId: run.goal_id,
      parentId: work ? run.issue_id! : undefined,
      inheritExecutionWorkspaceFromIssueId: work ? run.issue_id! : undefined,
      title: work?.text ?? `Goal run: ${run.bug_title}`,
      description: work ? `${work.payload?.instructions}\n\n${base}`
        : `Choose the approach for this bug using the steward skill. This goal is not a prescribed sequence.\n\n${base}`,
      assigneeAgentId: work ? settings.worker_id : settings.steward_id,
      status: "todo", priority: "medium", billingCode: run.billing_code, originKind, originId,
      assigneeAdapterOverrides: work?.payload?.model ? { adapterConfig: { model: work.payload.model } } : undefined,
    });
    return task;
  }

  async function summary(run: Run) {
    if (!run.issue_id) throw new Error("Goal run task is not ready");
    return ctx.issues.summaries.getOrchestration({
      companyId: run.company_id, issueId: run.issue_id, includeSubtree: true, billingCode: run.billing_code,
    });
  }

  async function requestWake(run: Run, issueId: string, assignee: string, signal: string, data: PluginIssueOrchestrationSummary) {
    const task = await ctx.issues.get(issueId, run.company_id);
    if (task?.assigneeAgentId !== assignee) {
      if (run.hold_reason !== "Task assignment changed") await ledger.hold(run, "Task assignment changed");
      return;
    }
    if (!["todo", "in_progress", "in_review"].includes(task.status)) return;
    const agent = await ctx.agents.get(assignee, run.company_id);
    const block = data.invocationBlocks.find((item) => item.issueId === issueId);
    if (!agent || ["paused", "pending_approval", "terminated", "error"].includes(agent.status) || block) {
      const reason = block?.reason ?? "The assigned agent is not available";
      if (run.hold_reason !== reason) await ledger.hold(run, reason);
      return;
    }
    const result = await ctx.issues.requestWakeup(issueId, run.company_id, {
      reason: signal, contextSource: "goal-loop", idempotencyKey: `${run.billing_code}:${signal}`,
    });
    if (result.queued || result.runId) {
      await ledger.add(run, { event_key: `wake:${signal}`, kind: "wake", text: signal, issue_id: issueId, run_id: result.runId });
      if (run.hold_reason) await ledger.hold(run, null);
    }
  }

  async function finishRun(run: Run, verdict: string) {
    if (run.issue_id) {
      const task = await ctx.issues.get(run.issue_id, run.company_id);
      if (task?.originKind === originKind && task.originId === `${run.goal_id}:${run.bug_id}` &&
          !["done", "cancelled"].includes(task.status)) {
        const status = ["blocked", "cap_reached"].includes(verdict) ? "blocked" : "done";
        if (task.status !== status) await ctx.issues.update(task.id, { status }, run.company_id);
      }
    }
    await ledger.finish(run, verdict);
    await ledger.add(run, { event_key: "run-settled", kind: "run_settled", text: verdict, issue_id: run.issue_id });
  }

  async function processRun(settings: Settings, key: RunKey) {
    let run = await ledger.getRun(key);
    if (!run) return;
    if (run.verdict) {
      if (!(await ledger.entries(run)).some((entry) => entry.event_key === "run-settled")) await finishRun(run, run.verdict);
      return;
    }
    const entries = await ledger.entries(run);
    const verdict = entries.find((entry) => ["fixed", "not_a_bug", "blocked"].includes(entry.kind));
    if (verdict) { await finishRun(run, verdict.kind); return; }
    const bug = await ctx.issues.get(run.bug_id, run.company_id);
    if (!bug || ["done", "cancelled"].includes(bug.status)) {
      await ledger.add(run, { event_key: "source-closed", kind: "observation", text: "The source bug closed or is no longer accessible" });
      await finishRun(run, "source_closed");
      return;
    }
    const expired = capReason(run, Date.now(), false);
    if (!run.issue_id && expired) { await finishRun(run, "cap_reached"); return; }
    if (!run.issue_id) {
      const issue = await ensureIssue(settings, run);
      await ledger.linkIssue(run, issue.id);
      run = { ...run, issue_id: issue.id };
    }
    const rootIssueId = run.issue_id!;
    const data = await summary(run);
    const starts = entries.filter((entry) => entry.kind === "work_requested");
    const cost = data.costs;
    if (run.spent_cents !== cost.costCents || run.attempts !== starts.length ||
        Number(run.input_tokens) !== cost.inputTokens || Number(run.output_tokens) !== cost.outputTokens) {
      await ledger.updateCost(run, cost, starts.length);
    }
    const limit = capReason({ ...run, spent_cents: cost.costCents }, Date.now(), false);
    const active = data.runs.some((item) => !terminalStatuses.has(item.status));
    if (limit && !active) {
      await ledger.add(run, { event_key: "cap-reached", kind: "observation", text: limit, issue_id: rootIssueId });
      await finishRun(run, "cap_reached");
      return;
    }
    if (limit) {
      if (run.hold_reason !== limit) await ledger.hold(run, limit);
      return;
    }
    const rootRuns = data.runs.filter((item) => item.issueId === rootIssueId && item.agentId === settings.steward_id);
    if (!rootRuns.length && !entries.some((entry) => entry.event_key === "wake:steward-initial")) {
      await requestWake(run, rootIssueId, settings.steward_id, "steward-initial", data);
      return;
    }
    for (const start of starts) {
      const linked = entries.find((entry) => entry.event_key === `child:${start.event_key}`);
      const issueId = linked?.issue_id ?? (await ensureIssue(settings, run, start)).id;
      if (!linked) {
        await ledger.add(run, { event_key: `child:${start.event_key}`, kind: "worker_task", text: start.text, issue_id: issueId });
      }
      const childRuns = data.runs.filter((item) => item.issueId === issueId && item.agentId === settings.worker_id);
      if (!childRuns.length && !entries.some((entry) => entry.event_key === `wake:${start.event_key}`)) {
        await requestWake(run, issueId, settings.worker_id, start.event_key, data);
      }
      for (const childRun of childRuns.filter((item) => terminalStatuses.has(item.status))) {
        const receipt = `completion:${childRun.id}`;
        if (!entries.some((entry) => entry.event_key === receipt)) {
          await ledger.add(run, { event_key: receipt, kind: "worker_finished", text: childRun.status, issue_id: issueId, run_id: childRun.id });
        }
      }
      const completion = latestCompletion(childRuns);
      const signal = completion && `completion:${completion.id}`;
      if (signal && start === starts.at(-1) && !rootRuns.some((item) => !terminalStatuses.has(item.status)) &&
          !entries.some((entry) => entry.event_key === `wake:${signal}`)) {
        await requestWake(run, rootIssueId, settings.steward_id, signal, data);
        return;
      }
    }
    const merge = entries.filter((entry) => entry.kind === "human_merge").at(-1);
    const mergeSignal = merge && `human-merge:${merge.revision}`;
    if (mergeSignal && !rootRuns.some((item) => !terminalStatuses.has(item.status)) &&
        !entries.some((entry) => entry.event_key === `wake:${mergeSignal}`)) {
      await requestWake(run, rootIssueId, settings.steward_id, mergeSignal, data);
    }
  }

  async function discover(settings: Settings, issueId?: string) {
    async function consider(issue: Awaited<ReturnType<typeof ctx.issues.get>>) {
      if (!issue || issue.projectId !== settings.source_project_id || issue.originKind?.startsWith("plugin:") ||
          !filingStatuses.some((status) => status === issue.status) ||
          !issue.labels?.some((label) => label.name.trim().toLowerCase() === "bug")) return;
      const key = { ...settings, bug_id: issue.id };
      await ledger.claim(key, settings, issue.title);
    }
    if (issueId) return consider(await ctx.issues.get(issueId, settings.company_id));
    for (const status of filingStatuses) {
      for (let offset = 0; ; offset += 100) {
        const issues = await ctx.issues.list({ companyId: settings.company_id, projectId: settings.source_project_id, status, limit: 100, offset });
        for (const issue of issues) await consider(issue);
        if (issues.length < 100) break;
      }
    }
  }

  async function reconcile(key: GoalKey, discovery?: true | string) {
    const settings = await ledger.getSettings(key);
    if (!settings?.enabled || (await ctx.goals.get(key.goal_id, key.company_id))?.status !== "active") return;
    if (discovery) await discover(settings, typeof discovery === "string" ? discovery : undefined);
    const runs = await ledger.openRuns(key);
    const failures: string[] = [];
    for (const run of runs) {
      try { await processRun(settings, run); }
      catch (error) { failures.push(message(error)); await ledger.hold(run, message(error).slice(0, 300)); }
    }
    if (failures.length) throw new Error(`${failures.length} goal run(s) need recovery: ${failures[0]}`);
  }

  async function authorize(params: Record<string, unknown>, actor: ToolRunContext) {
    const key: RunKey = { company_id: uuid(actor.companyId, "company ID"), goal_id: uuid(params.goalId, "goal ID"), bug_id: uuid(params.bugId, "bug ID") };
    const config = await assertEnabled(key);
    const run = await ledger.getRun(key);
    if (!run?.issue_id || actor.projectId !== config.runs_project_id || !(await ctx.issues.get(run.bug_id, key.company_id))) {
      throw new Error("No assigned goal run in this project");
    }
    const data = await summary(run);
    const current = data.runs.find((item) => item.id === actor.runId && item.agentId === actor.agentId && item.status === "running");
    const entries = await ledger.entries(run);
    const isSteward = actor.agentId === config.steward_id && current?.issueId === run.issue_id;
    const isWorker = actor.agentId === config.worker_id && current?.issueId &&
      entries.some((item) => item.kind === "worker_task" && item.issue_id === current.issueId);
    if (!current?.issueId || (!isSteward && !isWorker)) throw new Error("Only the assigned goal steward or worker can use this tool");
    const task = await ctx.issues.get(current.issueId, key.company_id);
    if (task?.assigneeAgentId !== actor.agentId) throw new Error("Task assignment changed");
    return { config, run, data, current, entries, isSteward, issueId: current.issueId };
  }

  function runTool(raw: unknown, actor: ToolRunContext, fn: (params: Record<string, unknown>) => Promise<string>) {
    return Promise.resolve().then(async () => {
      const params = asParams(raw);
      const key = { company_id: uuid(actor.companyId, "company ID"), goal_id: uuid(params.goalId, "goal ID") };
      return { content: await serialize(key, () => fn(params)) };
    }).catch((error) => ({ error: message(error) }));
  }

  ctx.tools.register(startWork.name, startWork, (raw, actor) => runTool(raw, actor, async (params) => {
    const { config, run, data, entries, isSteward, issueId } = await authorize(params, actor);
    if (!isSteward) throw new Error("Only the goal steward can start work");
    const eventKey = `work:${text(params.key, "request key", 80)}`;
    if (entries.some((entry) => entry.event_key === eventKey)) return "Work already requested under this key";
    if (run.verdict) throw new Error("This goal run already has a verdict");
    const starts = entries.filter((entry) => entry.kind === "work_requested");
    const reason = capReason({ ...run, attempts: starts.length, spent_cents: data.costs.costCents }, Date.now(), true);
    if (reason) throw new Error(reason);
    if (data.invocationBlocks.length || data.openBudgetIncidents.some((incident) => incident.thresholdType === "hard")) {
      throw new Error("Paperclip budget hold prevents more work");
    }
    if (starts.some((start) => {
      const child = entries.find((entry) => entry.event_key === `child:${start.event_key}`)?.issue_id;
      return !child || !entries.some((entry) => entry.kind === "worker_finished" && entry.issue_id === child) ||
        data.runs.some((item) => item.issueId === child && !terminalStatuses.has(item.status));
    })) throw new Error("Existing worker work has not settled");
    const model = params.model === undefined ? undefined : text(params.model, "worker model", 120);
    if (model && !config.worker_models.includes(model)) throw new Error("Worker model is not on the operator allowlist");
    const entry: Entry = {
      event_key: eventKey, kind: "work_requested", text: text(params.title, "title", 150),
      payload: { instructions: text(params.instructions, "instructions", 6000), model },
      issue_id: issueId, actor_id: actor.agentId, run_id: actor.runId,
    };
    await ledger.add(run, entry);
    await processRun(config, run);
    return `Work requested: ${entry.text}`;
  }));

  ctx.tools.register(recordEvidence.name, recordEvidence, (raw, actor) => runTool(raw, actor, async (params) => {
    const { run, data, entries, isSteward, issueId } = await authorize(params, actor);
    const eventKey = `evidence:${actor.agentId}:${text(params.key, "entry key", 80)}`;
    if (entries.some((entry) => entry.event_key === eventKey)) return "Evidence already recorded under this key";
    if (run.verdict) throw new Error("This goal run already has a verdict");
    const kind = text(params.kind, "evidence kind", 30);
    if (!evidenceKinds.has(kind)) throw new Error("Unknown evidence kind");
    const verdict = ["fixed", "not_a_bug", "blocked"].includes(kind);
    if (verdict && !isSteward) throw new Error("Only the goal steward may record a verdict");
    const gate = ["regression_failed", "regression_passed", "peer_review", "fixed"].includes(kind);
    const revision = gate ? text(params.revision, "candidate revision", 160) : undefined;
    const reference = gate || kind === "not_a_bug" ? text(params.reference, "artifact or run reference", 500)
      : params.reference ? text(params.reference, "artifact or run reference", 500) : undefined;
    if (kind === "fixed") {
      const reason = gateReason(entries, revision!, true);
      if (reason) throw new Error(reason);
    }
    await ledger.add(run, { event_key: eventKey, kind, text: text(params.text, "evidence", 4000), revision, reference,
      issue_id: issueId, run_id: actor.runId, actor_id: actor.agentId });
    if (verdict) {
      await ledger.updateCost(run, data.costs, entries.filter((entry) => entry.kind === "work_requested").length);
      await finishRun(run, kind);
    }
    return `Recorded ${kind}`;
  }));

  ctx.data.register("goal-options", async (params) => {
    const companyId = uuid(params.companyId, "company ID");
    return (await ctx.goals.list({ companyId, status: "active", limit: 100 })).map(({ id, title }) => ({ id, title }));
  });

  ctx.data.register("goal-runs", async (params) => {
    const key = { company_id: uuid(params.companyId, "company ID"), goal_id: uuid(params.goalId, "goal ID") };
    await assertGoal(key);
    const settings = await ledger.getSettings(key);
    const runs = await ledger.runsForGoal(key);
    const visible = await Promise.all(runs.map(async (run) => {
      if (!(await ctx.issues.get(run.bug_id, key.company_id))) return null;
      if (!run.issue_id) return { ...run, events: [] };
      if (!(await ctx.issues.get(run.issue_id, key.company_id))) return null;
      const [data, entries] = await Promise.all([summary(run), ledger.entries(run)]);
      const readable = new Set(data.subtreeIssueIds);
      return { ...run, events: entries.filter((entry) => !entry.issue_id || readable.has(entry.issue_id)) };
    }));
    return { settings, runs: visible.filter((run) => run !== null) };
  });

  function board(action: (key: GoalKey, params: Record<string, unknown>, userId: string) => Promise<unknown>) {
    return async (params: Record<string, unknown>, auth: { companyId: string | null; actor: { type: string; userId: string | null } }) => {
      if (auth.actor.type !== "user" || !auth.actor.userId) throw new Error("A board user is required");
      const key = { company_id: uuid(auth.companyId, "company ID"), goal_id: uuid(params.goalId, "goal ID") };
      return serialize(key, async () => { await assertGoal(key); return action(key, params, auth.actor.userId!); });
    };
  }

  ctx.actions.register("configure-goal", board(async (key, params) => {
    const previous = await ledger.getSettings(key);
    if (params.enabled === false) {
      if (previous) await ledger.saveSettings({ ...previous, enabled: false });
      return { enabled: false };
    }
    if (params.enabled !== true) throw new Error("Explicitly enable the goal loop");
    const projectId = uuid(params.projectId, "bug project ID");
    if (!(await ctx.projects.get(projectId, key.company_id))) throw new Error("Bug project is not available in this company");
    const limits = { cap_cents: boundedInt(params.capCents, "spend cap", 1_000_000),
      cap_attempts: boundedInt(params.capAttempts, "attempt cap", 20), cap_minutes: boundedInt(params.capMinutes, "time cap", 1440) };
    const doneTest = text(params.doneTest, "done test", 600);
    const modelList = typeof params.workerModels === "string" ? params.workerModels.split(",").map((name) => name.trim()).filter(Boolean) : [];
    if (modelList.length > 12 || modelList.some((name) => name.length > 120)) throw new Error("Invalid worker model allowlist");
    const [steward, worker, project] = await Promise.all([
      ctx.agents.managed.reconcile("steward", key.company_id), ctx.agents.managed.reconcile("worker", key.company_id),
      ctx.projects.managed.reconcile("goal-runs", key.company_id), ctx.skills.managed.reconcile("steward", key.company_id),
    ]);
    if (!steward.agentId || !worker.agentId || !project.projectId) throw new Error("Managed project or agents are not available");
    if (projectId === project.projectId) throw new Error("Use a separate source project for the bug signal");
    await ledger.saveSettings({ ...key, ...limits, enabled: true, done_test: doneTest,
      source_project_id: projectId, runs_project_id: project.projectId, steward_id: steward.agentId, worker_id: worker.agentId,
      worker_models: [...new Set(modelList)] });
    await reconcile(key, true);
    return { enabled: true };
  }));

  ctx.actions.register("reconcile-goal", board(async (key) => { await reconcile(key, true); return { checked: true }; }));

  ctx.actions.register("record-human-merge", board(async (key, params, userId) => {
    const config = await assertEnabled(key);
    const run = await ledger.getRun({ ...key, bug_id: uuid(params.bugId, "bug ID") });
    if (!run?.issue_id || run.verdict) throw new Error("This goal run is not awaiting evidence");
    const revision = text(params.revision, "candidate revision", 160);
    const reference = text(params.reference, "merge evidence", 500);
    const entries = await ledger.entries(run);
    const reason = gateReason(entries, revision, false);
    if (reason) throw new Error(reason);
    await ledger.add(run, { event_key: `merge:${revision}`, kind: "human_merge", text: "Board user recorded a human merge",
      revision, reference, actor_id: userId, issue_id: run.issue_id });
    await processRun(config, run);
    return { recorded: true };
  }));

  for (const event of events) ctx.events.on(event, async (notice) => {
    const isIssue = event === "issue.created" || event === "issue.updated";
    const id = notice.entityId;
    if (isIssue && !id) return;
    const configs = await ledger.enabledSettings(notice.companyId);
    await Promise.all(configs.map((key) => serialize(key, async () => {
      if (event.startsWith("agent.run.") && notice.actorId === key.steward_id && id) {
        const payload = asParams(notice.payload);
        if (typeof payload.issueId === "string") {
          const run = await ledger.runForRoot(key, payload.issueId);
          if (run) {
            const settled = await summary(run);
            const receipt = settled.runs.find((item) => item.id === id && terminalStatuses.has(item.status));
            if (receipt) {
              await ledger.add(run, { event_key: `steward:${id}`, kind: "steward_finished", text: receipt.status, issue_id: receipt.issueId, run_id: id });
              await ledger.updateCost(run, settled.costs, run.attempts);
            }
          }
        }
      }
      await reconcile(key, isIssue ? id : undefined);
    })));
  });

  return { idle: () => tails.size === 0 };
}

let loop: ReturnType<typeof registerGoalLoop> | undefined;
const plugin = definePlugin({
  async setup(ctx) { loop = registerGoalLoop(ctx); },
  async onIdleDrain() { return loop?.idle() ? "none" : "present"; },
});

export default plugin;
runWorker(plugin, import.meta.url);
