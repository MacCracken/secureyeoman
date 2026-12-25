import { defineConfig } from 'vitest/config';
import type { Plugin } from 'vite';

/** Vite plugin: treat .sql files as raw text exports (mirrors Bun's `with { type: 'text' }`). */
const sqlRaw: Plugin = {
  name: 'sql-raw',
  transform(code, id) {
    if (id.endsWith('.sql')) {
      return { code: `export default ${JSON.stringify(code)}`, map: null };
    }
  },
};

/**
 * Globs matching tests that require a real PostgreSQL database.
 * These are excluded from this config and live in vitest.db.config.ts.
 *
 * Keep in sync with vitest.db.config.ts include list.
 */
const DB_TEST_EXCLUDE = [
  // Explicit integration / e2e test directories
  'src/__integration__/**',
  'src/__e2e__/**',
  // Storage tests that use real DB (setupTestDb/initPool).
  // Mock-based *-storage.test.ts files are NOT excluded — they run here.
  'src/backup/backup-storage.test.ts',
  'src/chat/conversation-storage.test.ts',
  'src/logging/sqlite-storage.test.ts',
  'src/security/auth-storage.test.ts',
  'src/security/rbac-storage.test.ts',
  'src/security/sso-storage.test.ts',
  'src/soul/strategy-storage.test.ts',
  'src/task/task-storage.test.ts',
  'src/telemetry/alert-storage.test.ts',
  'src/tenants/tenant-storage.test.ts',
  'src/workflow/workflow-storage.test.ts',
  // Brain module — tests that use real DB (setupTestDb/initPool)
  'src/brain/brain.test.ts',
  'src/brain/brain-db-storage.test.ts',
  'src/brain/brain-db-manager.test.ts',
  'src/brain/debug2.test.ts',
  'src/brain/document-manager.test.ts',
  'src/brain/notebook-context.test.ts',
  'src/brain/brain-search-db.test.ts',
  'src/brain/vector/index-keeper-db.test.ts',
  'src/brain/cognitive-memory-db.test.ts',
  'src/brain/audit/audit-db.test.ts',
  // Mood, extensions, risk assessment and conversation analytics against real tables
  'src/simulation/simulation-db.test.ts',
  'src/extensions/extension-storage-db.test.ts',
  'src/risk-assessment/risk-assessment-db.test.ts',
  'src/analytics/analytics-db.test.ts',
  // Domain manager tests with real DB
  'src/soul/soul.test.ts',
  'src/soul/soul-db-storage.test.ts',
  'src/soul/soul-db-manager.test.ts',
  'src/spirit/spirit.test.ts',
  'src/spirit/spirit-db-storage.test.ts',
  'src/spirit/spirit-db-manager.test.ts',
  'src/workspace/workspace.test.ts',
  'src/mcp/mcp.test.ts',
  'src/dashboard/dashboard.test.ts',
  'src/experiment/experiment.test.ts',
  'src/comms/comms.test.ts',
  'src/marketplace/marketplace.test.ts',
  'src/marketplace/marketplace-db-storage.test.ts',
  'src/marketplace/marketplace-db-manager.test.ts',
  'src/marketplace/marketplace-db-community.test.ts',
  'src/config/system-preferences.test.ts',
  // Gateway DB tests
  'src/gateway/auth-middleware.test.ts',
  'src/gateway/auth-middleware-db-authn.test.ts',
  'src/gateway/auth-middleware-db-rbac.test.ts',
  'src/gateway/oauth-token.test.ts',
  // AI module with DB usage
  'src/ai/usage-history.test.ts',
  // Integration module DB tests
  'src/integrations/webhook-transform.test.ts',
  'src/integrations/outbound-webhook.test.ts',
  'src/integrations/integrations.test.ts',
  // Security DB tests not covered by *-storage pattern
  'src/security/auth.test.ts',
  'src/security/rotation/rotation.test.ts',
  'src/modules/security-module-db.test.ts',
  'src/modules/delegation-module-db.test.ts',
  'src/modules/audit-module-db.test.ts',
  'src/modules/secret-rotation-db.test.ts',
  'src/execution/approval-db.test.ts',
  'src/integrations/message-answer-db.test.ts',
  'src/ai/batch-inference-db.test.ts',
  'src/ai/provider-account-db.test.ts',
  'src/events/event-delivery-db.test.ts',
  // Peers, edge fleet and the standalone agent against real tables
  'src/a2a/storage-db.test.ts',
  'src/edge/edge-store-db.test.ts',
  'src/agent/agent-runtime-db.test.ts',
  // Storage / migration tests that use initPool directly
  'src/storage/migrations/runner.test.ts',
  'src/training/training-db.test.ts',
  'src/training/training-containers-db.test.ts',
  'src/simulation/training-experiments-db.test.ts',
  'src/soul/skill-counters-db.test.ts',
  'src/security-policy-db.test.ts',
  // Process-level integration tests (spawn full server, require running Postgres)
  'src/startup-time.test.ts',
  'src/memory-baseline.test.ts',
];

export default defineConfig({
  plugins: [sqlRaw],
  resolve: {
    conditions: ['source', 'development'],
  },
  test: {
    name: 'core:unit',
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.spec.ts'],
    exclude: DB_TEST_EXCLUDE,
    testTimeout: 30000,
    hookTimeout: 30000,
    // Unit tests have no shared state — run files in parallel
    fileParallelism: true,
    pool: 'forks',
    // Leave maxForks unset — Vitest defaults to available CPU count
  },
});
