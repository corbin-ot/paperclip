import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { Limits, RunBudget } from "./policy.js";

export type GoalKey = { company_id: string; goal_id: string };
export type RunKey = GoalKey & { bug_id: string };
export type Settings = GoalKey & Limits & {
  source_project_id: string; runs_project_id: string; steward_id: string; worker_id: string;
  enabled: boolean; done_test: string; worker_models: string[];
};
export type Run = RunKey & RunBudget & {
  bug_title: string; issue_id: string | null; billing_code: string; done_test: string;
  verdict: string | null; hold_reason: string | null; input_tokens: number; output_tokens: number;
};
export type Entry = {
  event_key: string; kind: string; text: string; revision?: string | null; reference?: string | null;
  issue_id?: string | null; run_id?: string | null; actor_id?: string | null;
  payload?: { instructions: string; model?: string }; created_at?: string;
};

const goalArgs = (key: GoalKey) => [key.company_id, key.goal_id];
const runArgs = (key: RunKey) => [...goalArgs(key), key.bug_id];
const goalWhere = "company_id = $1 AND goal_id = $2";
const runWhere = `${goalWhere} AND bug_id = $3`;

export function openLedger(db: PluginContext["db"]) {
  const settings = `${db.namespace}.goal_settings`;
  const runs = `${db.namespace}.goal_runs`;
  const events = `${db.namespace}.run_events`;
  return {
    async getSettings(key: GoalKey) {
      return (await db.query<Settings>(`SELECT * FROM ${settings} WHERE ${goalWhere}`, goalArgs(key)))[0];
    },
    enabledSettings(companyId?: string) {
      return companyId
        ? db.query<Settings>(`SELECT * FROM ${settings} WHERE company_id = $1 AND enabled`, [companyId])
        : db.query<Settings>(`SELECT * FROM ${settings} WHERE enabled`);
    },
    saveSettings(s: Settings) {
      return db.execute(`INSERT INTO ${settings}
        (company_id, goal_id, source_project_id, runs_project_id, steward_id, worker_id, enabled, cap_cents, cap_attempts, cap_minutes, done_test, worker_models)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,string_to_array($12, ',')) ON CONFLICT (company_id, goal_id) DO UPDATE SET
        source_project_id=EXCLUDED.source_project_id, enabled=EXCLUDED.enabled, cap_cents=EXCLUDED.cap_cents,
        cap_attempts=EXCLUDED.cap_attempts, cap_minutes=EXCLUDED.cap_minutes, done_test=EXCLUDED.done_test, worker_models=EXCLUDED.worker_models`,
        [...goalArgs(s), s.source_project_id, s.runs_project_id, s.steward_id, s.worker_id, s.enabled,
          s.cap_cents, s.cap_attempts, s.cap_minutes, s.done_test, s.worker_models.join(",")]);
    },
    async getRun(key: RunKey) {
      return (await db.query<Run>(`SELECT * FROM ${runs} WHERE ${runWhere}`, runArgs(key)))[0];
    },
    runsForGoal(key: GoalKey) {
      return db.query<Run>(`SELECT * FROM ${runs} WHERE ${goalWhere} ORDER BY created_at DESC LIMIT 50`, goalArgs(key));
    },
    async runForRoot(key: GoalKey, issueId: string) {
      return (await db.query<Run>(`SELECT * FROM ${runs} WHERE ${goalWhere} AND issue_id = $3`, [...goalArgs(key), issueId]))[0];
    },
    openRuns(key: GoalKey) {
      return db.query<Run>(`SELECT r.* FROM ${runs} r WHERE r.company_id = $1 AND r.goal_id = $2 AND (
        r.verdict IS NULL OR NOT EXISTS (SELECT 1 FROM ${events} e WHERE e.company_id = r.company_id AND e.goal_id = r.goal_id
          AND e.bug_id = r.bug_id AND e.event_key = 'run-settled')) ORDER BY r.created_at`, goalArgs(key));
    },
    claim(key: RunKey, config: Settings, title: string) {
      return db.execute(`INSERT INTO ${runs}
        (company_id, goal_id, bug_id, bug_title, billing_code, cap_cents, cap_attempts, cap_minutes, done_test)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (company_id, goal_id, bug_id) DO NOTHING`,
        [...runArgs(key), title, `goal:${key.goal_id}:${key.bug_id}`, config.cap_cents, config.cap_attempts, config.cap_minutes, config.done_test]);
    },
    linkIssue: (key: RunKey, issueId: string) => db.execute(`UPDATE ${runs} SET issue_id = $4 WHERE ${runWhere}`, [...runArgs(key), issueId]),
    updateCost: (key: RunKey, cost: {costCents: number; inputTokens: number; outputTokens: number}, attempts: number) =>
      db.execute(`UPDATE ${runs} SET spent_cents=$4,input_tokens=$5,output_tokens=$6,attempts=$7 WHERE ${runWhere}`,
        [...runArgs(key), cost.costCents, cost.inputTokens, cost.outputTokens, attempts]),
    hold: (key: RunKey, reason: string | null) =>
      db.execute(`UPDATE ${runs} SET hold_reason=$4 WHERE ${runWhere} AND hold_reason IS DISTINCT FROM $4`, [...runArgs(key), reason]),
    finish: (key: RunKey, verdict: string) =>
      db.execute(`UPDATE ${runs} SET verdict=$4,hold_reason=NULL WHERE ${runWhere} AND verdict IS NULL`, [...runArgs(key), verdict]),
    entries: (key: RunKey) => db.query<Entry>(`SELECT * FROM ${events} WHERE ${runWhere} ORDER BY id`, runArgs(key)),
    add: (key: RunKey, event: Entry) => db.execute(`INSERT INTO ${events}
        (company_id,goal_id,bug_id,event_key,kind,text,revision,reference,issue_id,run_id,actor_id,payload)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)
        ON CONFLICT (company_id,goal_id,bug_id,event_key) DO NOTHING`,
      [...runArgs(key), event.event_key, event.kind, event.text, event.revision ?? null, event.reference ?? null,
        event.issue_id ?? null, event.run_id ?? null, event.actor_id ?? null, JSON.stringify(event.payload ?? null)]),
  };
}
