-- 004_sy_core.sql — what the Rust server needs on top of the baselines.
--
-- Applied once and recorded in schema_migrations; a failed run is tried again
-- at the next start, so every statement must be safe to repeat.

-- ── Chat ────────────────────────────────────────────────────────────────────

-- Servers up to 0.5.5 stored messages without counting them on the
-- conversation or moving it up the list. Only wrong counts are touched.
UPDATE chat.conversations c
SET message_count = m.messages,
    updated_at = GREATEST(c.updated_at, m.newest)
FROM (
  SELECT conversation_id, COUNT(*)::int AS messages, MAX(created_at) AS newest
  FROM chat.messages
  GROUP BY conversation_id
) m
WHERE c.id = m.conversation_id
  AND c.message_count <> m.messages;

-- ── MCP service key ────────────────────────────────────────────────────────

-- The TypeScript gateway made this key itself and gave it, without a login, to
-- whoever asked from a private address, which is every client of a reverse
-- proxy. The service now signs in with MCP_CORE_API_KEY.
UPDATE auth.api_keys
SET revoked_at = (EXTRACT(epoch FROM now()) * 1000)::bigint
WHERE user_id = 'mcp-service'
  AND name = 'MCP Service (auto-provisioned)'
  AND revoked_at IS NULL;
DELETE FROM internal.auto_secrets WHERE name = 'MCP_SERVICE_API_KEY';

-- ── Personalities ───────────────────────────────────────────────────────────

-- The personality editor's voice profile choice. No foreign key: a deleted
-- profile falls back to the personality's plain `voice`.
ALTER TABLE soul.personalities ADD COLUMN IF NOT EXISTS voice_profile_id TEXT;

-- The TypeScript gateway seeded these at startup; sy-core reads them from the
-- table. A strategy that already uses one of the slugs is left as it is.
INSERT INTO soul.reasoning_strategies
  (id, name, slug, description, prompt_prefix, category, is_builtin, created_at, updated_at)
SELECT gen_random_uuid()::text, s.name, s.slug, s.description, s.prompt_prefix, s.category, true,
       (EXTRACT(epoch FROM now()) * 1000)::bigint, (EXTRACT(epoch FROM now()) * 1000)::bigint
FROM (VALUES
  ('standard', 'Standard', 'standard',
   'Baseline reasoning with no additional strategy modifications.',
   ''),
  ('chain-of-thought', 'Chain of Thought', 'chain_of_thought',
   'Sequential step-by-step reasoning that breaks complex problems into ordered logical steps.',
   'Think step by step. Break down your reasoning into numbered sequential steps. For each step, clearly state the sub-problem, your reasoning, and the intermediate conclusion before moving to the next step.'),
  ('tree-of-thought', 'Tree of Thought', 'tree_of_thought',
   'Explores multiple reasoning paths in parallel, evaluating and pruning to find the best approach.',
   'Generate multiple distinct reasoning paths for this problem. For each path, evaluate its promise and likelihood of leading to a correct solution. Prune unpromising paths early. Select and develop the most promising path to reach your final answer.'),
  ('reflexion', 'Reflexion', 'reflexion',
   'Produces an initial answer, then critically reflects on it and refines to address weaknesses.',
   'First produce your initial answer. Then critically reflect on it: identify weaknesses, gaps, or errors in your reasoning. Finally, produce a refined answer that addresses each weakness you identified.'),
  ('self-refine', 'Self-Refine', 'self_refine',
   'Iteratively improves responses by identifying and fixing the weakest aspect each iteration.',
   'Iteratively improve your response. After your initial answer, identify the single weakest aspect and improve it. Repeat for up to 3 passes. Each pass should produce a noticeably better result than the previous one.'),
  ('self-consistent', 'Self-Consistent', 'self_consistent',
   'Generates multiple independent reasoning chains and reports the consensus conclusion.',
   'Approach this problem using multiple independent reasoning chains. Generate at least 3 distinct lines of reasoning. Compare their conclusions. Report the consensus answer and note any disagreements between chains.'),
  ('chain-of-density', 'Chain of Density', 'chain_of_density',
   'Produces increasingly dense responses, starting broad and progressively compressing information.',
   'Respond with increasingly dense information. Start with a broad overview. Then compress and refine, adding more specific details while removing redundancy. Final pass should be maximally information-dense while remaining clear.'),
  ('argument-of-thought', 'Argument of Thought', 'argument_of_thought',
   'Applies formal argument structure with thesis, premises, counterarguments, and conclusion.',
   'Use formal argument structure. State your thesis clearly. Present your premises with supporting evidence. Consider counterarguments and address them. Draw your conclusion from the argument presented.')
) AS s (slug, name, category, description, prompt_prefix)
ON CONFLICT (slug) DO NOTHING;

-- sy-core 0.5.5 seeded the working days of its personalities as numbers, which neither the
-- editor nor the gateway reads. The days sit in the body as names.
UPDATE soul.personalities
   SET body = jsonb_set(body, '{activeHours,daysOfWeek}', '["mon", "tue", "wed", "thu", "fri"]')
 WHERE body #> '{activeHours,daysOfWeek}' = '[1, 2, 3, 4, 5]';

-- ── Proactive triggers and suggestions ──────────────────────────────────────

-- The TypeScript server created these tables itself at startup, so a database
-- that only the Rust server has used did not have them.
CREATE SCHEMA IF NOT EXISTS proactive;

CREATE TABLE IF NOT EXISTS proactive.triggers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    enabled BOOLEAN NOT NULL DEFAULT true,
    type TEXT NOT NULL,
    condition JSONB NOT NULL,
    action JSONB NOT NULL,
    approval_mode TEXT NOT NULL DEFAULT 'suggest',
    cooldown_ms INTEGER NOT NULL DEFAULT 0,
    limit_per_day INTEGER NOT NULL DEFAULT 0,
    builtin BOOLEAN NOT NULL DEFAULT false,
    last_fired_at TIMESTAMPTZ,
    fire_count INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS proactive.suggestions (
    id TEXT PRIMARY KEY,
    trigger_id TEXT NOT NULL REFERENCES proactive.triggers(id) ON DELETE CASCADE,
    trigger_name TEXT NOT NULL,
    action JSONB NOT NULL,
    context JSONB NOT NULL DEFAULT '{}',
    confidence REAL NOT NULL DEFAULT 1,
    suggested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    status TEXT NOT NULL DEFAULT 'pending',
    expires_at TIMESTAMPTZ NOT NULL,
    approved_at TIMESTAMPTZ,
    executed_at TIMESTAMPTZ,
    dismissed_at TIMESTAMPTZ,
    result JSONB
);

CREATE INDEX IF NOT EXISTS idx_triggers_type ON proactive.triggers(type);
CREATE INDEX IF NOT EXISTS idx_triggers_enabled ON proactive.triggers(enabled);
CREATE INDEX IF NOT EXISTS idx_suggestions_status ON proactive.suggestions(status);
CREATE INDEX IF NOT EXISTS idx_suggestions_trigger ON proactive.suggestions(trigger_id);

-- ── Reports ─────────────────────────────────────────────────────────────────

CREATE SCHEMA IF NOT EXISTS reports;

-- Generated audit reports. The TS gateway kept them in memory.
CREATE TABLE IF NOT EXISTS reports.reports (
    id           TEXT PRIMARY KEY,
    title        TEXT NOT NULL,
    format       TEXT NOT NULL CHECK (format IN ('json', 'html', 'csv')),
    generated_at BIGINT NOT NULL,
    entry_count  INTEGER NOT NULL,
    content      TEXT NOT NULL,
    created_by   TEXT
);

CREATE INDEX IF NOT EXISTS idx_reports_generated_at ON reports.reports (generated_at DESC);

-- ── SSO users ───────────────────────────────────────────────────────────────

-- What the identity provider calls a user who signed in through it, so that a
-- SCIM record can be matched to them: deactivating it ends their sessions. Not
-- in auth.users, whose unique email may belong to an account that an
-- administrator made for the same person.
CREATE TABLE IF NOT EXISTS auth.sso_identities (
    user_id       TEXT PRIMARY KEY,
    names         TEXT[] NOT NULL DEFAULT '{}',
    last_login_at BIGINT NOT NULL
);

-- Every request of a signed-in user looks for their SCIM record.
CREATE INDEX IF NOT EXISTS idx_scim_users_username_lower ON scim.users (lower(user_name));
CREATE INDEX IF NOT EXISTS idx_scim_users_email_lower ON scim.users (lower(email));

-- ── Edge fleet ──────────────────────────────────────────────────────────────

-- A node registers again whenever it starts. Without this index the TypeScript
-- gateway's upsert failed, so the table cannot hold duplicates.
CREATE UNIQUE INDEX IF NOT EXISTS uq_edge_nodes_node_id ON edge.nodes (node_id);

-- ── Editor annotations ──────────────────────────────────────────────────────

CREATE SCHEMA IF NOT EXISTS editor;

-- Passages of code marked in the editor as training data. The TS gateway kept
-- them in memory.
CREATE TABLE IF NOT EXISTS editor.annotations (
    id             TEXT PRIMARY KEY,
    file_path      TEXT NOT NULL,
    start_line     INTEGER NOT NULL,
    end_line       INTEGER NOT NULL,
    selected_text  TEXT NOT NULL,
    label          TEXT NOT NULL CHECK (label IN ('good', 'bad', 'instruction', 'response')),
    note           TEXT,
    personality_id TEXT,
    created_by     TEXT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_annotations_created_at ON editor.annotations (created_at DESC);

-- ── Model versions: what a rollback goes back to ────────────────────────────

-- A version recorded the model it replaced but not that model's provider, so
-- rolling back to a cloud model asked Ollama for it.
ALTER TABLE training.model_versions ADD COLUMN IF NOT EXISTS previous_provider TEXT;

-- ── Model cards ─────────────────────────────────────────────────────────────

-- The TypeScript gateway had the routes, but no migration ever created the
-- table, so every one of them failed.
CREATE SCHEMA IF NOT EXISTS responsible_ai;

CREATE TABLE IF NOT EXISTS responsible_ai.model_cards (
    id TEXT PRIMARY KEY,
    personality_id TEXT NOT NULL,
    model_name TEXT NOT NULL,
    version TEXT,
    intended_use TEXT NOT NULL,
    limitations TEXT NOT NULL,
    ethical_considerations TEXT,
    risk_classification TEXT
        CHECK (risk_classification IN ('minimal', 'limited', 'high', 'unacceptable')),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_model_cards_personality
    ON responsible_ai.model_cards(personality_id, updated_at DESC);

-- ── Training in the TypeScript gateway ──────────────────────────────────────

-- How a distillation job samples. The gateway wrote these columns before any
-- migration had them, so no job could be created.
ALTER TABLE training.distillation_jobs
    ADD COLUMN IF NOT EXISTS priority_mode TEXT NOT NULL DEFAULT 'uniform',
    ADD COLUMN IF NOT EXISTS curriculum_mode BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS counterfactual_mode BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS max_counterfactual_samples INTEGER NOT NULL DEFAULT 50,
    ADD COLUMN IF NOT EXISTS counterfactual_count INTEGER NOT NULL DEFAULT 0;

-- The steps of a pipeline run share one record. Without this index the
-- gateway's upsert failed, so the table cannot hold duplicates.
CREATE UNIQUE INDEX IF NOT EXISTS uq_pipeline_lineage_workflow_run
    ON training.pipeline_lineage (workflow_run_id);

-- What the gateway keeps on a model card and sy-core does not. NULL means that
-- nobody recorded it.
ALTER TABLE responsible_ai.model_cards
    ADD COLUMN IF NOT EXISTS training_data_summary JSONB,
    ADD COLUMN IF NOT EXISTS evaluation_results JSONB,
    ADD COLUMN IF NOT EXISTS fairness_assessment JSONB,
    ADD COLUMN IF NOT EXISTS deployed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS generated_by TEXT NOT NULL DEFAULT 'auto'
        CHECK (generated_by IN ('auto', 'manual'));

-- Analyses of evaluation runs, which only the gateway computes. An evaluation
-- run has no table of its own: eval_run_id is that of training.eval_scores.
CREATE TABLE IF NOT EXISTS responsible_ai.cohort_analyses (
    id TEXT PRIMARY KEY,
    eval_run_id TEXT NOT NULL,
    dataset_id TEXT NOT NULL,
    dimension TEXT NOT NULL,
    slices JSONB NOT NULL,
    total_samples INTEGER NOT NULL,
    overall_error_rate DOUBLE PRECISION NOT NULL,
    created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cohort_analyses_run
    ON responsible_ai.cohort_analyses (eval_run_id, created_at DESC);

CREATE TABLE IF NOT EXISTS responsible_ai.fairness_reports (
    id TEXT PRIMARY KEY,
    eval_run_id TEXT NOT NULL,
    dataset_id TEXT NOT NULL,
    protected_attribute TEXT NOT NULL,
    groups JSONB NOT NULL,
    demographic_parity DOUBLE PRECISION NOT NULL,
    equalized_odds DOUBLE PRECISION NOT NULL,
    disparate_impact_ratio DOUBLE PRECISION NOT NULL,
    passes_threshold BOOLEAN NOT NULL,
    threshold DOUBLE PRECISION NOT NULL,
    created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_fairness_reports_run
    ON responsible_ai.fairness_reports (eval_run_id, created_at DESC);

CREATE TABLE IF NOT EXISTS responsible_ai.shap_explanations (
    id TEXT PRIMARY KEY,
    eval_run_id TEXT,
    model_name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    response TEXT NOT NULL,
    input_tokens JSONB NOT NULL,
    prediction_score DOUBLE PRECISION,
    dimension TEXT,
    created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_shap_explanations_created
    ON responsible_ai.shap_explanations (created_at DESC);

-- ── Memory in the TypeScript gateway ────────────────────────────────────────

-- What the gateway's text search reads. The query has to repeat the expression
-- to the letter. An index, not a stored tsvector column: a column would rewrite
-- the whole table and rebuild its vector index with every reader locked out,
-- while an index build only makes writers wait, and it covers existing rows. It
-- comes before the ALTER TABLEs below, whose locks last until the end of this
-- file. left(): a tsvector holds 1 MB at most, and a longer text must not be
-- refused, or stop this migration.
CREATE INDEX IF NOT EXISTS idx_memories_content_fts ON brain.memories
    USING gin (to_tsvector('english', left(content, 100000)));

CREATE INDEX IF NOT EXISTS idx_knowledge_content_fts ON brain.knowledge
    USING gin (to_tsvector('english', left(topic || ' ' || content, 100000)));

-- Memory audits, cognitive memory (use of items, links between them) and the
-- composite mood state. Older migrations had all but the last; the current
-- 001 to 003 leave them out and the gateway still uses them.
CREATE TABLE IF NOT EXISTS brain.audit_reports (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL DEFAULT 'default',
    personality_id TEXT,
    scope TEXT NOT NULL CHECK (scope IN ('daily', 'weekly', 'monthly')),
    started_at BIGINT NOT NULL,
    completed_at BIGINT,
    pre_snapshot JSONB,
    post_snapshot JSONB,
    compression_summary JSONB,
    reorganization_summary JSONB,
    maintenance_summary JSONB,
    status TEXT NOT NULL DEFAULT 'running'
        CHECK (status IN ('running', 'completed', 'failed', 'pending_approval')),
    approved_by TEXT,
    approved_at BIGINT,
    error TEXT,
    created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
);

CREATE INDEX IF NOT EXISTS idx_audit_reports_personality
    ON brain.audit_reports (personality_id);
CREATE INDEX IF NOT EXISTS idx_audit_reports_scope
    ON brain.audit_reports (scope, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_reports_status
    ON brain.audit_reports (status);

CREATE TABLE IF NOT EXISTS brain.memory_archive (
    id TEXT PRIMARY KEY,
    original_memory_id TEXT NOT NULL,
    original_content TEXT NOT NULL,
    original_importance REAL NOT NULL DEFAULT 0.5,
    original_context JSONB DEFAULT '{}',
    transform_type TEXT NOT NULL
        CHECK (transform_type IN ('compressed', 'merged', 'reorganized', 'promoted', 'demoted')),
    audit_report_id TEXT,
    archived_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
    tenant_id TEXT NOT NULL DEFAULT 'default',
    FOREIGN KEY (audit_report_id) REFERENCES brain.audit_reports(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_archive_original
    ON brain.memory_archive (original_memory_id);
CREATE INDEX IF NOT EXISTS idx_memory_archive_report
    ON brain.memory_archive (audit_report_id);

CREATE TABLE IF NOT EXISTS brain.associations (
    source_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    weight REAL DEFAULT 0.0,
    co_activation_count INTEGER DEFAULT 1,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (source_id, target_id)
);

CREATE INDEX IF NOT EXISTS idx_associations_target ON brain.associations (target_id);
CREATE INDEX IF NOT EXISTS idx_associations_weight ON brain.associations (weight DESC);

ALTER TABLE brain.documents
    ADD COLUMN IF NOT EXISTS access_count INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS last_accessed BIGINT,
    ADD COLUMN IF NOT EXISTS confidence REAL DEFAULT 1.0;

ALTER TABLE brain.skills
    ADD COLUMN IF NOT EXISTS access_count INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS last_accessed BIGINT;

-- ACT-R base-level activation, as actrActivation in brain/activation.ts:
-- ln(n + 1) - 0.5 * ln(age in days / (n + 1)), where n counts the accesses.
CREATE OR REPLACE FUNCTION brain.activation_score(
    p_access_count INTEGER,
    p_last_accessed BIGINT,
    p_now_ms BIGINT
) RETURNS REAL AS $$
DECLARE
    n REAL;
    age_days REAL;
BEGIN
    n := GREATEST(p_access_count, 0)::REAL;
    age_days := GREATEST(
        (p_now_ms - COALESCE(p_last_accessed, p_now_ms)) / 86400000.0,
        0.1
    );
    RETURN LN(n + 1) - 0.5 * LN(age_days / (n + 1));
END;
$$ LANGUAGE plpgsql IMMUTABLE;

-- TEXT, not JSONB: the mood engine writes and parses the JSON itself.
CREATE TABLE IF NOT EXISTS simulation.composite_states (
    personality_id TEXT PRIMARY KEY,
    state_json TEXT NOT NULL,
    stress_json TEXT,
    energy_json TEXT,
    flow_json TEXT,
    circadian_json TEXT,
    updated_at BIGINT NOT NULL
);

-- The gateway takes in Excalidraw scenes too.
ALTER TABLE brain.documents
    DROP CONSTRAINT IF EXISTS documents_format_check,
    ADD CONSTRAINT documents_format_check
        CHECK (format IN ('pdf', 'html', 'md', 'txt', 'url', 'excalidraw'));

-- Which run of a distillation job made its file, and until when that run counts as
-- alive: the gateway that works on it renews the lease. A job that was running when
-- its gateway stopped could never be started again.
ALTER TABLE training.distillation_jobs
    ADD COLUMN IF NOT EXISTS run_id TEXT,
    ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ;

-- ── Conversation analytics in the TypeScript gateway ────────────────────────

-- How many messages a conversation had when a model last looked for entities in
-- it. One without entities was sent to the model again on every run.
ALTER TABLE chat.conversations ADD COLUMN IF NOT EXISTS entities_message_count INTEGER;

-- ── Agents ──────────────────────────────────────────────────────────────────

-- Who still works on a delegation or on a swarm, council, team or workflow
-- run. The server that executes it renews its lease; a run whose lease ran out
-- belongs to a server that stopped, and is failed by any of the others.
CREATE TABLE IF NOT EXISTS agents.run_leases (
    run_id TEXT PRIMARY KEY,
    expires_at TIMESTAMPTZ NOT NULL
);

-- The swarm templates and teams the TypeScript gateway added at startup, and
-- the reviewer profile they name, which nothing ever added. What is there
-- already under the same name is left as it is.
INSERT INTO agents.profiles (id, name, description, system_prompt, is_builtin)
VALUES ('builtin-reviewer', 'Reviewer',
        'Review agent. Checks work for correctness, security and quality, and says what to change.',
        'You are a specialized Reviewer agent. You are given a task and the work others did on it. Check that work for correctness, security problems and quality. Name each problem with its place, why it matters and how to fix it, most serious first, and say so plainly when there is none.',
        true)
ON CONFLICT DO NOTHING;

INSERT INTO agents.swarm_templates
  (id, name, description, strategy, roles, coordinator_profile, is_builtin, created_at)
SELECT t.name, t.name, t.description, t.strategy, t.roles::jsonb, t.coordinator, true,
       (EXTRACT(epoch FROM now()) * 1000)::bigint
FROM (VALUES
  ('research-and-code', 'sequential', NULL,
   'Sequential pipeline: researcher gathers information, coder implements, reviewer audits the result.',
   '[{"role":"researcher","profileName":"researcher","description":"Gather relevant information and context"},
     {"role":"coder","profileName":"coder","description":"Implement the solution based on research"},
     {"role":"reviewer","profileName":"reviewer","description":"Audit the implementation for quality and correctness"}]'),
  ('analyze-and-summarize', 'sequential', NULL,
   'Sequential pipeline: researcher gathers data, analyst interprets findings, summarizer produces a concise report.',
   '[{"role":"researcher","profileName":"researcher","description":"Gather raw data and sources"},
     {"role":"analyst","profileName":"analyst","description":"Interpret and analyze the data"},
     {"role":"summarizer","profileName":"summarizer","description":"Produce a concise, clear summary"}]'),
  ('parallel-research', 'parallel', 'analyst',
   'Two researchers work simultaneously on different angles; an analyst synthesizes their combined findings.',
   '[{"role":"researcher-a","profileName":"researcher","description":"Research primary angle"},
     {"role":"researcher-b","profileName":"researcher","description":"Research secondary angle"}]'),
  ('code-review', 'sequential', NULL,
   'Sequential pipeline: coder implements the task, reviewer checks for correctness and style.',
   '[{"role":"coder","profileName":"coder","description":"Implement the requested code"},
     {"role":"reviewer","profileName":"reviewer","description":"Review code for quality and correctness"}]'),
  ('prompt-engineering-quartet', 'sequential', NULL,
   'Sequential four-stage prompt engineering pipeline: prompt-crafter drafts the initial optimized prompt, context-engineer designs the information architecture, intent-engineer resolves ambiguity and confirms what is actually wanted, spec-engineer formalizes it as a verifiable contract with acceptance criteria and constraints.',
   '[{"role":"prompt-crafter","profileName":"prompt-crafter","description":"Diagnose weaknesses and rewrite the prompt using the optimal technique"},
     {"role":"context-engineer","profileName":"context-engineer","description":"Design the context window architecture — what to retrieve, compress, and include"},
     {"role":"intent-engineer","profileName":"intent-engineer","description":"Resolve ambiguity and confirm what is actually wanted before any prompt is written"},
     {"role":"spec-engineer","profileName":"spec-engineer","description":"Formalize the result as a verifiable contract with acceptance criteria and tiered constraints"}]')
) AS t (name, strategy, coordinator, description, roles)
ON CONFLICT DO NOTHING;

INSERT INTO agents.teams
  (id, name, description, members, coordinator_profile_name, is_builtin, created_at, updated_at)
SELECT t.id, t.name, t.description, t.members::jsonb, t.coordinator, true,
       (EXTRACT(epoch FROM now()) * 1000)::bigint, (EXTRACT(epoch FROM now()) * 1000)::bigint
FROM (VALUES
  ('builtin-full-stack', 'Full-Stack Development Crew', 'researcher',
   'A full-stack crew with research, coding, review, and specification roles. The coordinator assigns the right member based on task type.',
   '[{"role":"Researcher","profileName":"researcher","description":"Gathers information, analyzes requirements, and synthesises findings."},
     {"role":"Backend Engineer","profileName":"coder","description":"Implements APIs, database logic, and server-side features."},
     {"role":"Code Reviewer","profileName":"reviewer","description":"Reviews code for quality, security issues, and best practices."},
     {"role":"Spec Engineer","profileName":"spec-engineer","description":"Writes detailed technical specifications and acceptance criteria."}]'),
  ('builtin-research', 'Research Team', 'researcher',
   'A compact research team with a researcher and analyst. Best for information gathering and analysis tasks.',
   '[{"role":"Researcher","profileName":"researcher","description":"Gathers information and synthesises findings from multiple sources."},
     {"role":"Analyst","profileName":"analyst","description":"Analyses data, identifies patterns, and produces structured reports."}]'),
  ('builtin-security-audit', 'Security Audit Team', 'analyst',
   'A security-focused team for code audits and vulnerability assessments.',
   '[{"role":"Analyst","profileName":"analyst","description":"Identifies security issues and threat vectors."},
     {"role":"Code Reviewer","profileName":"reviewer","description":"Reviews code for security vulnerabilities and insecure patterns."},
     {"role":"Spec Engineer","profileName":"spec-engineer","description":"Documents findings and writes remediation specifications."}]')
) AS t (id, name, coordinator, description, members)
WHERE NOT EXISTS (SELECT 1 FROM agents.teams b WHERE b.name = t.name AND b.is_builtin)
ON CONFLICT DO NOTHING;

-- ── Memory audits and semantic search in the TypeScript gateway ─────────────

-- Whose memory an audit took out. Without it the health of one personality
-- counted what was compressed for all of them.
ALTER TABLE brain.memory_archive ADD COLUMN IF NOT EXISTS personality_id TEXT;

-- Which entries a vector index holds (it can lie in a service or in files), and a hash of
-- the text, personality and embedding model that each vector was made from. The gateway
-- writes to its index what is missing here or has changed, for instance all that was stored
-- before semantic search was switched on. Gateways with different indexes can share this
-- database, so each index has its own rows.
CREATE TABLE IF NOT EXISTS brain.vector_index (
    store TEXT NOT NULL,
    entry_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    PRIMARY KEY (store, entry_id)
);

-- ── Code execution in the TypeScript gateway ────────────────────────────────

-- Who asked for an approval and when it was used: it holds for this user and is
-- used up by one run. The user of a session tells who has used a runtime before.
ALTER TABLE execution.approvals ADD COLUMN IF NOT EXISTS requested_by TEXT;
ALTER TABLE execution.approvals ADD COLUMN IF NOT EXISTS used_at TIMESTAMPTZ;
ALTER TABLE execution.sessions ADD COLUMN IF NOT EXISTS user_id TEXT;

-- ── Single sign-on and webhooks in the TypeScript gateway ───────────────────

-- What the ID token has to repeat: one that was issued for another sign-in is refused.
ALTER TABLE auth.sso_state ADD COLUMN IF NOT EXISTS nonce TEXT;

-- The webhook deliveries that were taken in, so that none is processed twice. A
-- signature stays valid, and whoever sees one request could send it again.
CREATE TABLE IF NOT EXISTS integration.webhook_deliveries (
    id TEXT PRIMARY KEY,
    received_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_received
    ON integration.webhook_deliveries (received_at);

-- ── Workflow schedules in the TypeScript gateway ────────────────────────────

-- Who saved a workflow with a schedule trigger, the role they had, and the personality
-- that did it: it runs with their rights. A workflow without a row, as the built-in ones,
-- is started by nobody. Each due time (Unix ms) belongs to the gateway that sets it here.
CREATE TABLE IF NOT EXISTS workflow.schedules (
    workflow_id UUID PRIMARY KEY REFERENCES workflow.definitions (id) ON DELETE CASCADE,
    user_id TEXT,
    role TEXT,
    personality_id TEXT,
    last_due_at BIGINT NOT NULL DEFAULT 0
);

-- How often the instructions of a skill were given to the model.
ALTER TABLE brain.skills ADD COLUMN IF NOT EXISTS invoked_count INTEGER NOT NULL DEFAULT 0;

-- ── Answers to messages of the platforms in the TypeScript gateway ──────────

-- What a personality wants to send but may not send itself: a user looks at it in the
-- group chat view and sends or discards it. metadata holds what the platform needs to
-- send the text as an answer (thread, mail headers).
CREATE TABLE IF NOT EXISTS integration.drafts (
    id TEXT PRIMARY KEY,
    integration_id TEXT NOT NULL REFERENCES integration.integrations (id) ON DELETE CASCADE,
    chat_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    question TEXT NOT NULL,
    sender_name TEXT NOT NULL,
    text TEXT NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    personality_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at BIGINT NOT NULL,
    decided_at BIGINT,
    decided_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_drafts_pending
    ON integration.drafts (created_at DESC) WHERE status = 'pending';

-- The conversation of one chat is read before every answer.
CREATE INDEX IF NOT EXISTS idx_int_messages_chat
    ON integration.messages (integration_id, chat_id, id DESC);

-- ── Secret rotation in the TypeScript gateway ───────────────────────────────

-- The replaced secrets lay here in the clear. They are kept in internal.auto_secrets
-- now, encrypted.
DELETE FROM rotation.previous_values;

-- ── Agent name ──────────────────────────────────────────────────────────────

-- Servers up to 0.5.5 stored the first name under a key that nothing reads.
-- Without one the dashboard asks to set up an agent that already exists.
INSERT INTO soul.meta (key, value, updated_at)
SELECT 'agent_name', value, updated_at FROM soul.meta WHERE key = 'agentName'
ON CONFLICT (key) DO NOTHING;
DELETE FROM soul.meta WHERE key = 'agentName';
