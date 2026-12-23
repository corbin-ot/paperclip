import { useState, type FormEvent } from "react";
import { useHostNavigation, usePluginAction, usePluginData, type PluginDetailTabProps, type PluginPageProps } from "@paperclipai/plugin-sdk/ui";
import type { Entry, Run, Settings } from "../ledger.js";
import { failureMessage } from "../policy.js";

type View = { settings: Settings | null; runs: Array<Run & { events: Entry[] }> };
const field = "grid gap-1 text-sm";
const panel = "grid max-w-3xl gap-3";
const control = "rounded-md border border-border bg-background px-3 py-2 text-sm";
const button = `${control} hover:bg-accent disabled:opacity-50`;
const focus = "focus-visible:ring-2 focus-visible:ring-ring";
const input = `${control} ${focus}`;
const kindLabel: Record<string, string> = {
  regression_failed: "Failing regression", regression_passed: "Passing regression", peer_review: "Second review",
  human_merge: "Human merge", work_requested: "Work requested", worker_task: "Worker task", worker_finished: "Worker finished",
  wake: "Wake requested", cap_reached: "Cap reached", not_a_bug: "Not a bug", source_closed: "Source closed",
  decision: "Decision", observation: "Observation", steward_finished: "Steward finished", run_settled: "Run settled", fixed: "Fixed", blocked: "Blocked",
};
const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export function GoalRunsLink() {
  const nav = useHostNavigation();
  return <a {...nav.linkProps("/goal-runs")} className="flex items-center px-3 py-2 text-sm font-medium text-foreground/80 hover:bg-accent/50">Goal runs</a>;
}

export function GoalRunsPage({ context }: PluginPageProps) {
  const [goalId, setGoalId] = useState("");
  const { data, loading, error } = usePluginData<Array<{ id: string; title: string }>>("goal-options", { companyId: context.companyId });
  const selected = data?.some((goal) => goal.id === goalId) ? goalId : data?.[0]?.id;
  return <main className={`${panel} p-6`}>
    <label className={field}>Goal
      <select className={input} value={selected ?? ""} onChange={(event) => setGoalId(event.currentTarget.value)} disabled={!data?.length}>
        {!data?.length && <option value="">No active goals</option>}
        {data?.map((goal) => <option key={goal.id} value={goal.id}>{goal.title}</option>)}
      </select>
    </label>
    {loading && <p>Loading goals…</p>}
    {error && <p role="alert">Could not load goals: {error.message}</p>}
    {selected && <GoalRuns key={selected} context={{ ...context, entityId: selected, entityType: "goal" }} />}
  </main>;
}

export function GoalRuns({ context }: PluginDetailTabProps) {
  const { companyId, companyPrefix, entityId: goalId } = context;
  const { data, loading, error, refresh } = usePluginData<View>("goal-runs", { companyId, goalId });
  const configure = usePluginAction("configure-goal");
  const reconcile = usePluginAction("reconcile-goal");
  const recordMerge = usePluginAction("record-human-merge");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const scope = { companyId, goalId };
  const settings = data?.settings;

  async function act(work: () => Promise<unknown>, success: string) {
    setBusy(true);
    setProblem(null);
    setNotice(null);
    try { await work(); refresh(); setNotice(success); }
    catch (failure) { setProblem(failureMessage(failure)); }
    finally { setBusy(false); }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    void act(() => configure({ ...scope, enabled: true, projectId: values.projectId, doneTest: values.doneTest,
      capCents: Number(values.capCents), capAttempts: Number(values.capAttempts), capMinutes: Number(values.capMinutes), workerModels: values.workerModels }), "Goal settings saved.");
  }

  if (loading && !data) return <p>Loading goal runs…</p>;
  if (error && !data) return <p role="alert">Could not load goal runs: {error.message}</p>;
  if (!data) return null;
  return <section aria-label="Goal runs" className={panel}>
    <header className="grid gap-2 text-sm">
      <h2 className="text-xl font-bold">Goal runs</h2>
      <p>Watch open tasks labeled <strong>bug</strong> in one project. The steward chooses the work; the plugin records the evidence.</p>
      <p><strong>{settings?.enabled ? "Enabled" : "Not enabled"}</strong>{settings ? ` · ${money(settings.cap_cents)}, ${settings.cap_attempts} ${settings.cap_attempts === 1 ? "attempt" : "attempts"}, ${settings.cap_minutes} minutes per bug` : ""}</p>
    </header>
    {problem && <p role="alert">{problem}</p>}
    {notice && <p role="status">{notice}</p>}
    <div className="flex flex-wrap gap-2">
      <button className={`${button} ${focus}`} type="button" onClick={refresh} disabled={busy}>Refresh ledger</button>
      {settings?.enabled && <>
        <button className={`${button} ${focus}`} type="button" disabled={busy} onClick={() => void act(() => reconcile(scope), "Checked the bug project.")}>Check for bugs</button>
        <button className={`${button} ${focus}`} type="button" disabled={busy} onClick={() => void act(() => configure({ ...scope, enabled: false }), "Goal loop disabled.")}>Disable goal loop</button>
      </>}
    </div>
    <details open={!settings}>
      <summary>Goal settings</summary>
      <form key={JSON.stringify(settings)} onSubmit={save} className={panel}>
        <p>The two managed agents start paused. Before resuming them, install their tool connection and set the agent and project budgets in Paperclip.</p>
        <label className={field}>Bug project ID<input className={input} name="projectId" required defaultValue={settings?.source_project_id} /></label>
        <label className={field}>Done test<input className={input} name="doneTest" required maxLength={600} defaultValue={settings?.done_test} /></label>
        <div className="flex flex-wrap gap-3">
          <label className={field}>Spend cap (cents)<input className={input} name="capCents" type="number" min={1} max={1000000} required defaultValue={settings?.cap_cents} /></label>
          <label className={field}>Attempt cap<input className={input} name="capAttempts" type="number" min={1} max={20} required defaultValue={settings?.cap_attempts} /></label>
          <label className={field}>Time cap (minutes)<input className={input} name="capMinutes" type="number" min={1} max={1440} required defaultValue={settings?.cap_minutes} /></label>
        </div>
        <label className={field}>Allowed worker models (optional, comma separated)<input className={input} name="workerModels" defaultValue={settings?.worker_models.join(", ")} /></label>
        <div><button className={`${button} ${focus}`} type="submit" disabled={busy}>{settings?.enabled ? "Save goal settings" : "Enable goal loop"}</button></div>
      </form>
    </details>
    {!data.runs.length && <p>No bug runs have been recorded for this goal.</p>}
    {data.runs.map((run) => <article key={run.bug_id} className="grid min-w-0 gap-2 border-t border-border pt-3 text-sm">
      <h3 className="text-lg font-semibold">{run.bug_title}</h3>
      <p><strong>{run.verdict ? kindLabel[run.verdict] ?? run.verdict.replaceAll("_", " ") : "In progress"}</strong>{" · "}
        {money(run.spent_cents)} of {money(run.cap_cents)} · {run.attempts} of {run.cap_attempts} attempts</p>
      {run.hold_reason && <p role="status">{run.hold_reason}</p>}
      <p style={{ overflowWrap: "anywhere" }}><code className="text-xs text-muted-foreground">{run.billing_code}</code></p>
      {companyPrefix && <p><a href={`/${companyPrefix}/issues/${run.bug_id}`}>Source bug</a>{run.issue_id && <> · <a href={`/${companyPrefix}/issues/${run.issue_id}`}>Run task</a></>}</p>}
      <details open>
        <summary>Evidence ({run.events.length})</summary>
        <ol className="grid gap-1 pl-4" style={{ overflowWrap: "anywhere", listStyle: "decimal" }}>
          {run.events.map((entry) => <li key={entry.event_key}>
            <strong>{kindLabel[entry.kind] ?? entry.kind}</strong>: {entry.text}
            {entry.revision && <> · <code>{entry.revision}</code></>}
            {entry.reference && <> · {entry.reference}</>}
            {entry.issue_id && companyPrefix && <> · <a href={`/${companyPrefix}/issues/${entry.issue_id}`}>Task</a></>}
          </li>)}
        </ol>
      </details>
      {!run.verdict && settings?.enabled && <details>
        <summary>Record an existing human merge</summary>
        <form className={panel} onSubmit={(event) => {
          event.preventDefault();
          const values = Object.fromEntries(new FormData(event.currentTarget));
          void act(() => recordMerge({ ...scope, bugId: run.bug_id, revision: values.revision, reference: values.reference }), "Human merge evidence recorded.");
        }}>
          <p>This records evidence only. It does not merge code.</p>
          <label className={field}>Reviewed candidate revision<input className={input} name="revision" required maxLength={160} /></label>
          <label className={field}>Merge evidence<input className={input} name="reference" required maxLength={500} /></label>
          <div><button className={`${button} ${focus}`} type="submit" disabled={busy}>Record human merge</button></div>
        </form>
      </details>}
    </article>)}
  </section>;
}
