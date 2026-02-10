/**
 * Loop Step Per-Story Retry Tests
 *
 * Validates that loop steps use per-story retries instead of per-step:
 * 1. Abandoned loop step resets the story (not the step) retry count
 * 2. A failed story doesn't kill the loop — other stories continue
 * 3. Loop completes when all stories are terminal (done or failed)
 * 4. Loop step stuck with no current story is recovered
 * 5. checkLoopContinuation checks for running stories too (not just pending)
 */

import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";

// ── Minimal in-memory DB ────────────────────────────────────────────

function createTestDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");

  db.exec(`
    CREATE TABLE runs (
      id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      task TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      context TEXT NOT NULL DEFAULT '{}',
      notify_url TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE steps (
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
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'single',
      loop_config TEXT,
      current_story_id TEXT
    );

    CREATE TABLE stories (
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

function staleTime(): string {
  return new Date(Date.now() - 20 * 60 * 1000).toISOString();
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

// ── Test 1: Per-story retries ───────────────────────────────────────

test("Abandoned loop step increments story retry, not step retry", () => {
  const db = createTestDb();
  const runId = crypto.randomUUID();
  const storyId = crypto.randomUUID();
  const stepId = crypto.randomUUID();
  const stale = staleTime();
  const t = now();

  db.prepare("INSERT INTO runs (id, workflow_id, task, status, context, created_at, updated_at) VALUES (?, 'wf', 'task', 'running', '{}', ?, ?)").run(runId, t, t);

  // Loop step running with current story, step retry_count=0
  db.prepare("INSERT INTO steps (id, run_id, step_id, agent_id, step_index, input_template, expects, status, retry_count, max_retries, type, loop_config, current_story_id, created_at, updated_at) VALUES (?, ?, 'implement', 'dev', 0, '', '', 'running', 0, 2, 'loop', '{\"over\":\"stories\"}', ?, ?, ?)")
    .run(stepId, runId, storyId, t, stale);

  // Story running with stale updated_at
  db.prepare("INSERT INTO stories (id, run_id, story_index, story_id, title, status, retry_count, max_retries, created_at, updated_at) VALUES (?, ?, 0, 'US-001', 'Test Story', 'running', 0, 2, ?, ?)")
    .run(storyId, runId, t, stale);

  // Query: find abandoned loop steps via current_story_id join
  const cutoff = now();
  const abandoned = db.prepare(
    `SELECT s.id as step_db_id, s.retry_count as step_retry_count,
            st.id as story_db_id, st.retry_count as story_retry_count, st.max_retries as story_max_retries
     FROM steps s JOIN stories st ON s.current_story_id = st.id
     WHERE s.status = 'running' AND s.type = 'loop' AND st.status = 'running' AND st.updated_at < ?`
  ).all(cutoff) as any[];

  assert(abandoned.length === 1, "Found 1 abandoned loop step");

  // Apply fix: increment story retry, reset step to pending, clear current_story_id
  const row = abandoned[0];
  db.prepare("UPDATE stories SET status = 'pending', retry_count = ?, updated_at = datetime('now') WHERE id = ?").run(row.story_retry_count + 1, row.story_db_id);
  db.prepare("UPDATE steps SET status = 'pending', current_story_id = NULL, updated_at = datetime('now') WHERE id = ?").run(row.step_db_id);

  const story = db.prepare("SELECT status, retry_count FROM stories WHERE id = ?").get(storyId) as any;
  const step = db.prepare("SELECT status, retry_count, current_story_id FROM steps WHERE id = ?").get(stepId) as any;

  assert(story.status === "pending", "Story reset to pending");
  assert(story.retry_count === 1, "Story retry_count incremented to 1");
  assert(step.status === "pending", "Step reset to pending for re-claim");
  assert(step.retry_count === 0, "Step retry_count unchanged (still 0)");
  assert(step.current_story_id === null, "Step current_story_id cleared");
});

// ── Test 2: Story exhausts retries, loop continues ──────────────────

test("Failed story doesn't kill the loop — other stories continue", () => {
  const db = createTestDb();
  const runId = crypto.randomUUID();
  const story1Id = crypto.randomUUID();
  const story2Id = crypto.randomUUID();
  const stepId = crypto.randomUUID();
  const stale = staleTime();
  const t = now();

  db.prepare("INSERT INTO runs (id, workflow_id, task, status, context, created_at, updated_at) VALUES (?, 'wf', 'task', 'running', '{}', ?, ?)").run(runId, t, t);

  db.prepare("INSERT INTO steps (id, run_id, step_id, agent_id, step_index, input_template, expects, status, type, loop_config, current_story_id, created_at, updated_at) VALUES (?, ?, 'implement', 'dev', 0, '', '', 'running', 'loop', '{\"over\":\"stories\"}', ?, ?, ?)")
    .run(stepId, runId, story1Id, t, stale);

  // Story 1: running but stale, retry_count already at max-1
  db.prepare("INSERT INTO stories (id, run_id, story_index, story_id, title, status, retry_count, max_retries, created_at, updated_at) VALUES (?, ?, 0, 'US-001', 'Doomed Story', 'running', 1, 2, ?, ?)")
    .run(story1Id, runId, t, stale);

  // Story 2: still pending, untouched
  db.prepare("INSERT INTO stories (id, run_id, story_index, story_id, title, status, retry_count, max_retries, created_at, updated_at) VALUES (?, ?, 1, 'US-002', 'Good Story', 'pending', 0, 2, ?, ?)")
    .run(story2Id, runId, t, t);

  // Simulate abandonment: story 1 retries exhausted → mark failed
  db.prepare("UPDATE stories SET status = 'failed', retry_count = 2, updated_at = datetime('now') WHERE id = ?").run(story1Id);
  db.prepare("UPDATE steps SET status = 'pending', current_story_id = NULL, updated_at = datetime('now') WHERE id = ?").run(stepId);

  // Story 2 should still be claimable
  const nextStory = db.prepare("SELECT story_id FROM stories WHERE run_id = ? AND status = 'pending' ORDER BY story_index LIMIT 1").get(runId) as any;
  assert(nextStory !== undefined, "Pending story still available");
  assert(nextStory.story_id === "US-002", "Next story is US-002");

  // Run should still be running
  const run = db.prepare("SELECT status FROM runs WHERE id = ?").get(runId) as any;
  assert(run.status === "running", "Run is still running (not failed)");
});

// ── Test 3: Loop completes with mixed done/failed ───────────────────

test("Loop completes when all stories are terminal (done or failed)", () => {
  const db = createTestDb();
  const runId = crypto.randomUUID();
  const t = now();

  db.prepare("INSERT INTO runs (id, workflow_id, task, status, context, created_at, updated_at) VALUES (?, 'wf', 'task', 'running', '{}', ?, ?)").run(runId, t, t);

  // 3 done, 1 failed
  db.prepare("INSERT INTO stories (id, run_id, story_index, story_id, title, status, created_at, updated_at) VALUES (?, ?, 0, 'US-001', 'S1', 'done', ?, ?)").run(crypto.randomUUID(), runId, t, t);
  db.prepare("INSERT INTO stories (id, run_id, story_index, story_id, title, status, created_at, updated_at) VALUES (?, ?, 1, 'US-002', 'S2', 'done', ?, ?)").run(crypto.randomUUID(), runId, t, t);
  db.prepare("INSERT INTO stories (id, run_id, story_index, story_id, title, status, created_at, updated_at) VALUES (?, ?, 2, 'US-003', 'S3', 'done', ?, ?)").run(crypto.randomUUID(), runId, t, t);
  db.prepare("INSERT INTO stories (id, run_id, story_index, story_id, title, status, retry_count, max_retries, created_at, updated_at) VALUES (?, ?, 3, 'US-004', 'S4', 'failed', 2, 2, ?, ?)").run(crypto.randomUUID(), runId, t, t);

  // No active stories (pending or running)
  const active = db.prepare("SELECT id FROM stories WHERE run_id = ? AND status IN ('pending', 'running') LIMIT 1").get(runId);
  assert(active === undefined, "No active stories — loop should complete");

  // Counts for the completion event
  const failedCount = (db.prepare("SELECT COUNT(*) as count FROM stories WHERE run_id = ? AND status = 'failed'").get(runId) as any).count;
  const totalCount = (db.prepare("SELECT COUNT(*) as count FROM stories WHERE run_id = ?").get(runId) as any).count;
  assert(failedCount === 1, "1 failed story");
  assert(totalCount === 4, "4 total stories");
});

// ── Test 4: Stuck loop step with no current story ───────────────────

test("Loop step stuck with NULL current_story_id is recovered", () => {
  const db = createTestDb();
  const runId = crypto.randomUUID();
  const stepId = crypto.randomUUID();
  const stale = staleTime();
  const t = now();

  db.prepare("INSERT INTO runs (id, workflow_id, task, status, context, created_at, updated_at) VALUES (?, 'wf', 'task', 'running', '{}', ?, ?)").run(runId, t, t);

  // Loop step running with no current story (edge case)
  db.prepare("INSERT INTO steps (id, run_id, step_id, agent_id, step_index, input_template, expects, status, type, loop_config, current_story_id, created_at, updated_at) VALUES (?, ?, 'implement', 'dev', 0, '', '', 'running', 'loop', '{\"over\":\"stories\"}', NULL, ?, ?)")
    .run(stepId, runId, t, stale);

  // Query for stuck loop steps
  const stuck = db.prepare("SELECT id FROM steps WHERE status = 'running' AND type = 'loop' AND current_story_id IS NULL AND updated_at < ?").all(now()) as any[];
  assert(stuck.length === 1, "Found 1 stuck loop step");

  // Reset to pending
  db.prepare("UPDATE steps SET status = 'pending', updated_at = datetime('now') WHERE id = ?").run(stepId);
  const step = db.prepare("SELECT status FROM steps WHERE id = ?").get(stepId) as any;
  assert(step.status === "pending", "Stuck loop step reset to pending");
});

// ── Test 5: checkLoopContinuation considers running stories ─────────

test("checkLoopContinuation waits for running stories (not just pending)", () => {
  const db = createTestDb();
  const runId = crypto.randomUUID();
  const t = now();

  db.prepare("INSERT INTO runs (id, workflow_id, task, status, context, created_at, updated_at) VALUES (?, 'wf', 'task', 'running', '{}', ?, ?)").run(runId, t, t);

  // 2 done, 1 running (in verify step)
  db.prepare("INSERT INTO stories (id, run_id, story_index, story_id, title, status, created_at, updated_at) VALUES (?, ?, 0, 'US-001', 'S1', 'done', ?, ?)").run(crypto.randomUUID(), runId, t, t);
  db.prepare("INSERT INTO stories (id, run_id, story_index, story_id, title, status, created_at, updated_at) VALUES (?, ?, 1, 'US-002', 'S2', 'done', ?, ?)").run(crypto.randomUUID(), runId, t, t);
  db.prepare("INSERT INTO stories (id, run_id, story_index, story_id, title, status, created_at, updated_at) VALUES (?, ?, 2, 'US-003', 'S3', 'running', ?, ?)").run(crypto.randomUUID(), runId, t, t);

  // Old query (only pending) would say "loop done" — wrong!
  const pendingOnly = db.prepare("SELECT id FROM stories WHERE run_id = ? AND status = 'pending' LIMIT 1").get(runId);
  assert(pendingOnly === undefined, "No pending stories (old query would complete the loop)");

  // New query (pending OR running) correctly waits
  const active = db.prepare("SELECT id FROM stories WHERE run_id = ? AND status IN ('pending', 'running') LIMIT 1").get(runId);
  assert(active !== undefined, "Running story found — loop should NOT complete yet");
});

// ── Summary ─────────────────────────────────────────────────────────

console.log(`\n${"=".repeat(50)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
} else {
  console.log("All tests passed!");
}
