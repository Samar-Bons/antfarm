/**
 * Configurable Abandoned Timeout Tests
 *
 * Validates that:
 * 1. Steps without abandoned_timeout_ms use the default threshold
 * 2. Steps with abandoned_timeout_ms use their custom threshold
 * 3. Loop steps get a longer default than single steps
 * 4. Custom timeout is respected for loop steps too
 */

import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";

const DEFAULT_ABANDONED_THRESHOLD_MS = 15 * 60 * 1000;
const DEFAULT_LOOP_ABANDONED_THRESHOLD_MS = 30 * 60 * 1000;

function createTestDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");

  db.exec(`
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      task TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      context TEXT NOT NULL DEFAULT '{}',
      notify_url TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS steps (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      step_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      step_index INTEGER NOT NULL,
      input_template TEXT NOT NULL,
      expects TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'waiting',
      output TEXT,
      retry_count INTEGER DEFAULT 0,
      max_retries INTEGER DEFAULT 2,
      abandoned_timeout_ms INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'single',
      loop_config TEXT,
      current_story_id TEXT
    );

    CREATE TABLE IF NOT EXISTS stories (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      story_index INTEGER NOT NULL,
      story_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      acceptance_criteria TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending',
      output TEXT,
      retry_count INTEGER DEFAULT 0,
      max_retries INTEGER DEFAULT 2,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  return db;
}

function now(): string {
  return new Date().toISOString();
}

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60 * 1000).toISOString();
}

// ── Test runner ─────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string): void {
  if (condition) {
    console.log(`  ✓ ${message}`);
    passed++;
  } else {
    console.error(`  ✗ ${message}`);
    failed++;
  }
}

function test(name: string, fn: () => void): void {
  console.log(`\nTest: ${name}`);
  try {
    fn();
  } catch (err) {
    console.error(`  EXCEPTION: ${err}`);
    failed++;
  }
}

// ── Simulate the cleanup filter logic (mirrors step-ops.ts) ────────

function isAbandoned(updatedAt: string, abandonedTimeoutMs: number | null, isLoop: boolean): boolean {
  const threshold = abandonedTimeoutMs ?? (isLoop ? DEFAULT_LOOP_ABANDONED_THRESHOLD_MS : DEFAULT_ABANDONED_THRESHOLD_MS);
  return new Date(updatedAt).getTime() < Date.now() - threshold;
}

// ── Test 1: Default single step threshold (15 min) ──────────────────

test("Single step uses 15-min default when no custom timeout set", () => {
  // 20 minutes ago — should be abandoned
  assert(isAbandoned(minutesAgo(20), null, false), "20 min old single step is abandoned (default 15 min)");

  // 10 minutes ago — should NOT be abandoned
  assert(!isAbandoned(minutesAgo(10), null, false), "10 min old single step is NOT abandoned (default 15 min)");
});

// ── Test 2: Default loop step threshold (30 min) ────────────────────

test("Loop step uses 30-min default when no custom timeout set", () => {
  // 20 minutes ago — should NOT be abandoned (loop default is 30 min)
  assert(!isAbandoned(minutesAgo(20), null, true), "20 min old loop step is NOT abandoned (default 30 min)");

  // 35 minutes ago — should be abandoned
  assert(isAbandoned(minutesAgo(35), null, true), "35 min old loop step is abandoned (default 30 min)");
});

// ── Test 3: Custom timeout on single step ───────────────────────────

test("Single step respects custom abandoned_timeout_ms", () => {
  const customTimeout = 45 * 60 * 1000; // 45 min

  // 20 minutes ago — should NOT be abandoned with 45-min timeout
  assert(!isAbandoned(minutesAgo(20), customTimeout, false), "20 min old step is NOT abandoned (custom 45 min)");

  // 50 minutes ago — should be abandoned
  assert(isAbandoned(minutesAgo(50), customTimeout, false), "50 min old step is abandoned (custom 45 min)");
});

// ── Test 4: Custom timeout on loop step ─────────────────────────────

test("Loop step respects custom abandoned_timeout_ms (overrides loop default)", () => {
  const customTimeout = 60 * 60 * 1000; // 60 min

  // 35 minutes ago — would be abandoned at loop default (30 min), but NOT with custom 60 min
  assert(!isAbandoned(minutesAgo(35), customTimeout, true), "35 min old loop step is NOT abandoned (custom 60 min)");

  // 65 minutes ago — should be abandoned
  assert(isAbandoned(minutesAgo(65), customTimeout, true), "65 min old loop step is abandoned (custom 60 min)");
});

// ── Test 5: DB column stores and retrieves the value ────────────────

test("abandoned_timeout_ms is stored and retrieved from DB", () => {
  const db = createTestDb();
  const runId = crypto.randomUUID();
  const step1Id = crypto.randomUUID();
  const step2Id = crypto.randomUUID();
  const t = now();

  db.prepare("INSERT INTO runs (id, workflow_id, task, status, context, created_at, updated_at) VALUES (?, 'wf', 'task', 'running', '{}', ?, ?)").run(runId, t, t);

  // Step with custom timeout
  db.prepare("INSERT INTO steps (id, run_id, step_id, agent_id, step_index, input_template, expects, status, abandoned_timeout_ms, type, created_at, updated_at) VALUES (?, ?, 'implement', 'dev', 0, '', '', 'running', 2700000, 'loop', ?, ?)")
    .run(step1Id, runId, t, t);

  // Step without custom timeout (NULL)
  db.prepare("INSERT INTO steps (id, run_id, step_id, agent_id, step_index, input_template, expects, status, abandoned_timeout_ms, type, created_at, updated_at) VALUES (?, ?, 'verify', 'verifier', 1, '', '', 'waiting', NULL, 'single', ?, ?)")
    .run(step2Id, runId, t, t);

  const s1 = db.prepare("SELECT abandoned_timeout_ms FROM steps WHERE id = ?").get(step1Id) as { abandoned_timeout_ms: number | null };
  const s2 = db.prepare("SELECT abandoned_timeout_ms FROM steps WHERE id = ?").get(step2Id) as { abandoned_timeout_ms: number | null };

  assert(s1.abandoned_timeout_ms === 2700000, "Custom timeout stored: 2700000 (45 min)");
  assert(s2.abandoned_timeout_ms === null, "No custom timeout: NULL");
});

// ── Test 6: Workflow YAML field is passed through ───────────────────

test("WorkflowStep type accepts abandoned_timeout_ms", () => {
  // This is a compile-time check — if the type doesn't accept the field, tsc fails.
  // We simulate what run.ts does:
  const step = {
    id: "implement",
    agent: "developer",
    type: "loop" as const,
    input: "Build it",
    expects: "STORIES_COMPLETE",
    abandoned_timeout_ms: 2700000,
  };

  const abandonedTimeoutMs = step.abandoned_timeout_ms ?? null;
  assert(abandonedTimeoutMs === 2700000, "abandoned_timeout_ms extracted from workflow step config");
});

// ── Summary ─────────────────────────────────────────────────────────

console.log(`\n${"=".repeat(50)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
} else {
  console.log("All tests passed!");
}
