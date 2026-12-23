CREATE TABLE IF NOT EXISTS plugin_goal_loop_ad9010f80e.goal_settings (
  company_id uuid NOT NULL,
  goal_id uuid NOT NULL,
  source_project_id uuid NOT NULL,
  runs_project_id uuid NOT NULL,
  steward_id uuid NOT NULL,
  worker_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  cap_cents integer NOT NULL CHECK (cap_cents > 0),
  cap_attempts integer NOT NULL CHECK (cap_attempts BETWEEN 1 AND 20),
  cap_minutes integer NOT NULL CHECK (cap_minutes BETWEEN 1 AND 1440),
  done_test text NOT NULL,
  worker_models text[] NOT NULL,
  PRIMARY KEY (company_id, goal_id),
  UNIQUE (company_id, source_project_id)
);

CREATE TABLE IF NOT EXISTS plugin_goal_loop_ad9010f80e.goal_runs (
  company_id uuid NOT NULL,
  goal_id uuid NOT NULL,
  bug_id uuid NOT NULL,
  bug_title text NOT NULL,
  issue_id uuid,
  billing_code text NOT NULL,
  cap_cents integer NOT NULL,
  cap_attempts integer NOT NULL,
  cap_minutes integer NOT NULL,
  done_test text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  spent_cents integer NOT NULL DEFAULT 0,
  input_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  attempts integer NOT NULL DEFAULT 0,
  verdict text,
  hold_reason text,
  PRIMARY KEY (company_id, goal_id, bug_id),
  FOREIGN KEY (company_id, goal_id) REFERENCES plugin_goal_loop_ad9010f80e.goal_settings (company_id, goal_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS plugin_goal_loop_ad9010f80e.run_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id uuid NOT NULL,
  goal_id uuid NOT NULL,
  bug_id uuid NOT NULL,
  event_key text NOT NULL,
  kind text NOT NULL,
  text text NOT NULL,
  revision text,
  reference text,
  issue_id uuid,
  run_id uuid,
  actor_id text,
  payload jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, goal_id, bug_id, event_key),
  FOREIGN KEY (company_id, goal_id, bug_id) REFERENCES plugin_goal_loop_ad9010f80e.goal_runs (company_id, goal_id, bug_id) ON DELETE CASCADE
);
