/**
 * Regression tests for the App's (desktop >= 4.x) session-list visibility of
 * ACP-created sessions, driven through the App-port API: `recordCreatedSession`
 * seeds a fresh row, `applySessionFacts`/`applySessionDeleted` mirror the
 * backend's authoritative `sessions-index` summaries, and
 * `applySessionPresentation` merges the snapshot-derived display fields.
 *
 * History: the old upsertSessionTask inserted a row whose identity and
 * `cli_*` mirror columns stayed NULL, but the App's list query requires
 * `cli_created_at IS NOT NULL` — the row was written, yet a session created
 * from an editor was listed only after an App relaunch. The create seed now
 * writes the full identity + mirror row, and later facts maintain it.
 *
 * Unlike tasks-index.test.ts these run the production statements against the
 * real `node:sqlite` on the real 4.2.0 schema: the behavior under test IS the
 * SQL (NULL semantics, the host_id guard, the mirror columns), so a fake that
 * re-implements each statement would only assert itself. The schema below is
 * the App's DDL verbatim, keeping the indexes on the columns these statements
 * write; its triggers guard task_purge, which nothing here exercises.
 */

import { mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applySessionDeleted,
  applySessionFacts,
  applySessionPresentation,
  recordCreatedSession,
  renameSessionTask,
  placementForSession,
  SEARCHABLE_TEXT_MAX_CHARS,
} from "../src/tasks-index.js";
import { ZCODE_CREDS_PATH } from "../src/utils.js";

// vite would try to resolve a static `node:sqlite` import as a file — the
// same require() escape the catalog real-backend test uses. The production
// loader's dynamic import("node:sqlite") hits the same wall, so the module id
// is answered with the REAL module: nothing here is a fake.
const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");
vi.mock("node:sqlite", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
});

// tasks-index.ts derives this same path next to config.json under the
// hermetic HOME (tests/setup/hermetic-home.ts).
const DB_PATH = path.join(path.dirname(ZCODE_CREDS_PATH), "tasks-index.sqlite");
const PROJECT_ROOT = "/ws/bolo&kaichuang";
const NESTED_ROOT = path.join(PROJECT_ROOT, "kaichuang");
const OTHER_ROOT = "/ws/not-a-project";
const PROJECT_ID = "proj-1";
const NESTED_PROJECT_ID = "proj-nested";
const T0 = 1_797_000_000_000;
const MINUTE_MS = 60_000;

const APP_4X_DDL = `
CREATE TABLE hosts (
 host_id TEXT PRIMARY KEY, kind TEXT NOT NULL, target_json TEXT, membership_id TEXT,
 position INTEGER NOT NULL DEFAULT 0, last_connection_status TEXT, last_connection_error TEXT, last_opened_at INTEGER);
CREATE TABLE projects (
 project_id TEXT PRIMARY KEY, host_id TEXT NOT NULL REFERENCES hosts(host_id), name TEXT NOT NULL,
 name_overridden INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
 pinned_at INTEGER, deleted INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE UNIQUE INDEX idx_projects_host_name ON projects(host_id,name) WHERE deleted=0;
CREATE TABLE project_roots (
 project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
 root_path TEXT NOT NULL, position INTEGER NOT NULL, is_primary INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(project_id,root_path));
CREATE TABLE tasks (
        workspace_key TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        workspace_identity TEXT,
        task_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        task_status TEXT,
        provider TEXT,
        mode TEXT NOT NULL DEFAULT 'build',
        model TEXT,
        migration_source TEXT,
        forked_from_task_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        unread_at INTEGER,
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        deleted INTEGER NOT NULL DEFAULT 0,
        title_overridden INTEGER NOT NULL DEFAULT 0,
        meta_json TEXT NOT NULL DEFAULT '{}', searchable_text TEXT NOT NULL DEFAULT '', cron_automation_id TEXT, last_unread_at INTEGER NOT NULL DEFAULT 0, off_peak_task_id TEXT, host_id TEXT, root_path TEXT, project_id TEXT, execution_directories TEXT, sort_order INTEGER, cli_title TEXT, handoff_pending INTEGER NOT NULL DEFAULT 0, cli_title_source TEXT, cli_created_at INTEGER, cli_updated_at INTEGER, cli_last_outcome TEXT, cli_deleted INTEGER, worktree_root TEXT, unarchived_at INTEGER,
        PRIMARY KEY (workspace_key, task_id)
      );
CREATE UNIQUE INDEX idx_tasks_host_task ON tasks(host_id,task_id);
CREATE INDEX idx_tasks_project ON tasks(project_id,archived,cli_updated_at DESC) WHERE deleted=0;
`;

/** The index before the identity / mirror columns existed: listed by workspace_key alone. */
const PRE_4X_DDL = `
CREATE TABLE tasks (
        workspace_key TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        workspace_identity TEXT,
        task_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        task_status TEXT,
        provider TEXT,
        mode TEXT NOT NULL DEFAULT 'build',
        model TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        unread_at INTEGER,
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        deleted INTEGER NOT NULL DEFAULT 0,
        title_overridden INTEGER NOT NULL DEFAULT 0,
        meta_json TEXT NOT NULL DEFAULT '{}', searchable_text TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (workspace_key, task_id)
      );
`;

/**
 * The App's own session-list query (TaskIndexRepo, 4.2.0): a workspace's
 * visible, unpinned, unarchived ZCode Agent sessions, newest first.
 */
function appList(db: InstanceType<typeof DatabaseSync>, workspaceKey: string): string[] {
  const rows = db
    .prepare(
      "SELECT task_id FROM tasks WHERE workspace_key = ? AND cli_created_at IS NOT NULL " +
        "AND deleted = 0 AND coalesce(cli_deleted, 0) = 0 AND provider = 'glm' " +
        "AND pinned = 0 AND archived = 0 " +
        "ORDER BY cli_updated_at DESC, cli_created_at DESC, task_id DESC",
    )
    .all(workspaceKey) as Array<{ task_id: string }>;
  return rows.map((r) => r.task_id);
}

function row(db: InstanceType<typeof DatabaseSync>, taskId: string): Record<string, unknown> {
  return db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as Record<string, unknown>;
}

function rowCount(db: InstanceType<typeof DatabaseSync>, taskId: string): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_id = ?").get(taskId) as {
    n: number;
  }).n;
}

function seedProject(
  db: InstanceType<typeof DatabaseSync>,
  projectId = PROJECT_ID,
  root = PROJECT_ROOT,
): void {
  db.exec("INSERT OR IGNORE INTO hosts (host_id, kind) VALUES ('local', 'local')");
  db.prepare(
    "INSERT INTO projects (project_id, host_id, name, position, created_at, updated_at) " +
      "VALUES (?, 'local', ?, 0, ?, ?)",
  ).run(projectId, `project ${projectId}`, T0, T0);
  db.prepare(
    "INSERT INTO project_roots (project_id, root_path, position, is_primary) VALUES (?, ?, 0, 1)",
  ).run(projectId, root);
}

/** A row as the App itself wrote it: identity set, mirror filled, generated title. */
function seedAppRow(db: InstanceType<typeof DatabaseSync>, taskId: string): void {
  db.prepare(
    "INSERT INTO tasks (workspace_key, workspace_path, task_id, title, task_status, provider, " +
      "mode, model, created_at, updated_at, meta_json, host_id, root_path, project_id, " +
      "handoff_pending, cli_title, cli_title_source, cli_created_at, cli_updated_at, cli_deleted) " +
      "VALUES (?, ?, ?, 'App title', 'completed', 'glm', 'yolo', 'acct/model', ?, ?, ?, " +
      "'local', ?, ?, 8, 'App title', 'generated', ?, ?, 0)",
  ).run(
    PROJECT_ROOT,
    PROJECT_ROOT,
    taskId,
    T0 - 10 * MINUTE_MS,
    T0 - 10 * MINUTE_MS,
    JSON.stringify({ taskId, title: "App title", createdAt: T0 - 10 * MINUTE_MS }),
    PROJECT_ROOT,
    PROJECT_ID,
    T0 - 10 * MINUTE_MS,
    T0 - 10 * MINUTE_MS,
  );
}

let db: InstanceType<typeof DatabaseSync>;

function openIndex(ddl: string): void {
  mkdirSync(path.dirname(DB_PATH), { recursive: true });
  db = new DatabaseSync(DB_PATH);
  db.exec(ddl);
}

/** Seed a session row through the production create path (workspace PROJECT_ROOT). */
async function seedSession(taskId: string, title = ""): Promise<void> {
  await recordCreatedSession({
    taskId,
    workspacePath: PROJECT_ROOT,
    title,
    createdAt: T0,
    updatedAt: T0,
    mode: "build",
  });
}

function metaOf(taskId: string): Record<string, unknown> {
  return JSON.parse(String(row(db, taskId)["meta_json"])) as Record<string, unknown>;
}

beforeEach(() => {
  // Only Date is faked: the production code's busy-retry sleeps stay real.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});

afterEach(() => {
  db?.close();
  rmSync(DB_PATH, { force: true });
  vi.useRealTimers();
});

describe("recordCreatedSession on the App's 4.x index", () => {
  beforeEach(() => {
    openIndex(APP_4X_DDL);
    seedProject(db);
  });

  it("admits the new row into the App's session list with its full identity", async () => {
    await expect(
      recordCreatedSession({
        taskId: "sess_new",
        workspacePath: PROJECT_ROOT,
        title: "",
        createdAt: T0,
        updatedAt: T0,
        mode: "build",
      }),
    ).resolves.toBe(true);

    expect(appList(db, PROJECT_ROOT)).toEqual(["sess_new"]);
    expect(row(db, "sess_new")).toMatchObject({
      host_id: "local",
      root_path: PROJECT_ROOT,
      project_id: PROJECT_ID,
      handoff_pending: 8,
      title: "",
      cli_title: "",
      cli_title_source: "default",
      cli_created_at: T0,
      cli_updated_at: T0,
      cli_deleted: 0,
      deleted: 0,
      title_overridden: 0,
      provider: "glm",
    });
    // traceId defaults to the task id.
    expect(metaOf("sess_new")["traceId"]).toBe("sess_new");
  });

  it("carries the create snapshot's mode/model/thoughtLevel in meta_json", async () => {
    await recordCreatedSession({
      taskId: "sess_meta",
      workspacePath: PROJECT_ROOT,
      title: "fix the login bug",
      traceId: "trace_9",
      createdAt: T0,
      updatedAt: T0 + MINUTE_MS,
      mode: "yolo",
      model: "acct/model",
      thoughtLevel: "high",
    });

    expect(metaOf("sess_meta")).toMatchObject({
      taskId: "sess_meta",
      traceId: "trace_9",
      title: "fix the login bug",
      titleOverridden: false,
      workspacePath: PROJECT_ROOT,
      createdAt: T0,
      updatedAt: T0 + MINUTE_MS,
      mode: "yolo",
      model: "acct/model",
      thoughtLevel: "high",
      provider: "glm",
    });
  });

  it("leaves a row the App owns exactly as it was", async () => {
    seedAppRow(db, "sess_app");
    const before = row(db, "sess_app");

    await recordCreatedSession({
      taskId: "sess_app",
      workspacePath: PROJECT_ROOT,
      title: "bridge",
      createdAt: T0,
      updatedAt: T0,
      mode: "build",
    });

    expect(row(db, "sess_app")).toEqual(before);
    expect(rowCount(db, "sess_app")).toBe(1);
  });

  it("keeps project_id NULL for a workspace that is no project's root", async () => {
    await recordCreatedSession({
      taskId: "sess_orphan",
      workspacePath: OTHER_ROOT,
      title: "",
      createdAt: T0,
      updatedAt: T0,
      mode: "build",
    });

    expect(row(db, "sess_orphan")).toMatchObject({
      host_id: "local",
      root_path: OTHER_ROOT,
      project_id: null,
    });
    expect(appList(db, OTHER_ROOT)).toEqual(["sess_orphan"]);
  });

  it("keeps project_id NULL when two live projects claim the same root", async () => {
    seedProject(db, "proj-2");

    await recordCreatedSession({
      taskId: "sess_ambiguous",
      workspacePath: PROJECT_ROOT,
      title: "",
      createdAt: T0,
      updatedAt: T0,
      mode: "build",
    });

    expect(row(db, "sess_ambiguous")["project_id"]).toBeNull();
  });
});

describe("applySessionFacts on the App's 4.x index", () => {
  beforeEach(() => {
    openIndex(APP_4X_DDL);
    seedProject(db);
  });

  it("creates the identity+mirror row when the session is first seen", async () => {
    await expect(
      applySessionFacts({
        taskId: "sess_facts",
        workspacePath: PROJECT_ROOT,
        title: "Fix the login bug",
        titleSource: "generated",
        lastOutcome: "completed",
        createdAt: T0,
        lastActivityAt: T0 + MINUTE_MS,
        parentSessionId: "sess_parent",
      }),
    ).resolves.toBe(true);

    expect(appList(db, PROJECT_ROOT)).toEqual(["sess_facts"]);
    expect(row(db, "sess_facts")).toMatchObject({
      host_id: "local",
      root_path: PROJECT_ROOT,
      project_id: PROJECT_ID,
      handoff_pending: 8,
      title: "Fix the login bug",
      cli_title: "Fix the login bug",
      cli_title_source: "generated",
      cli_created_at: T0,
      cli_updated_at: T0 + MINUTE_MS,
      cli_last_outcome: "completed",
      cli_deleted: 0,
      deleted: 0,
      task_status: "completed",
      forked_from_task_id: "sess_parent",
      provider: "glm",
    });
    expect(metaOf("sess_facts")).toMatchObject({
      taskId: "sess_facts",
      traceId: "sess_facts",
      title: "Fix the login bug",
      workspacePath: PROJECT_ROOT,
      createdAt: T0,
      updatedAt: T0 + MINUTE_MS,
      mode: "default",
      provider: "glm",
      forkedFromTaskId: "sess_parent",
      status: "completed",
    });
  });

  it("replaces the App's still-unmaterialized placeholder row", async () => {
    // The App's reservation: cli_created_at NULL and created_at 0.
    db.prepare(
      "INSERT INTO tasks (workspace_key, workspace_path, task_id, title, created_at, updated_at) " +
        "VALUES (?, ?, 'sess_reserved', 'reserved', 0, 0)",
    ).run(PROJECT_ROOT, PROJECT_ROOT);

    await applySessionFacts({
      taskId: "sess_reserved",
      workspacePath: PROJECT_ROOT,
      title: "Real title",
      titleSource: "first_input",
      lastOutcome: "completed",
      createdAt: T0,
      lastActivityAt: T0 + MINUTE_MS,
    });

    expect(rowCount(db, "sess_reserved")).toBe(1);
    expect(row(db, "sess_reserved")).toMatchObject({
      title: "Real title",
      cli_title: "Real title",
      cli_title_source: "first_input",
      cli_created_at: T0,
      cli_updated_at: T0 + MINUTE_MS,
      handoff_pending: 8,
      project_id: PROJECT_ID,
      deleted: 0,
    });
    expect(appList(db, PROJECT_ROOT)).toEqual(["sess_reserved"]);
  });

  it("updates the cli_* mirror, title, outcome and timestamps on an existing row", async () => {
    await seedSession("sess_update", "Seed title");
    vi.setSystemTime(T0 + 10 * MINUTE_MS);

    await expect(
      applySessionFacts({
        taskId: "sess_update",
        workspacePath: PROJECT_ROOT,
        title: "Generated title",
        titleSource: "generated",
        lastOutcome: "completed",
        createdAt: T0 + 5 * MINUTE_MS,
        lastActivityAt: T0 + 10 * MINUTE_MS,
      }),
    ).resolves.toBe(true);

    expect(row(db, "sess_update")).toMatchObject({
      title: "Generated title",
      cli_title: "Generated title",
      cli_title_source: "generated",
      title_overridden: 0,
      task_status: "completed",
      cli_last_outcome: "completed",
      created_at: T0 + 5 * MINUTE_MS,
      updated_at: T0 + 10 * MINUTE_MS,
      cli_created_at: T0 + 5 * MINUTE_MS,
      cli_updated_at: T0 + 10 * MINUTE_MS,
      deleted: 0,
      cli_deleted: 0,
    });
    expect(appList(db, PROJECT_ROOT)).toEqual(["sess_update"]);
  });

  it("keeps the title of a row the App pinned with the title handoff bit", async () => {
    await seedSession("sess_pinned", "Seed title");
    db.prepare(
      "UPDATE tasks SET title = 'My own name', cli_title = 'My own name'," +
        " title_overridden = 1, handoff_pending = handoff_pending | 2 WHERE task_id = ?",
    ).run("sess_pinned");

    await applySessionFacts({
      taskId: "sess_pinned",
      workspacePath: PROJECT_ROOT,
      title: "A later generated title",
      titleSource: "generated",
      lastOutcome: "completed",
      createdAt: T0,
      lastActivityAt: T0 + MINUTE_MS,
    });

    const written = row(db, "sess_pinned");
    expect(written["title"]).toBe("My own name");
    expect(written["title_overridden"]).toBe(1);
  });

  it("keeps a custom-pinned title against a later generated push", async () => {
    await seedSession("sess_custom", "Seed title");
    await applySessionFacts({
      taskId: "sess_custom",
      workspacePath: PROJECT_ROOT,
      title: "My own name",
      titleSource: "custom",
      createdAt: T0,
      lastActivityAt: T0,
    });

    await applySessionFacts({
      taskId: "sess_custom",
      workspacePath: PROJECT_ROOT,
      title: "A later generated title",
      titleSource: "generated",
      createdAt: T0,
      lastActivityAt: T0 + MINUTE_MS,
    });

    expect(row(db, "sess_custom")).toMatchObject({
      title: "My own name",
      cli_title: "My own name",
      cli_title_source: "custom",
      title_overridden: 1,
    });
  });

  it("stores the backend's raw outcome on a fresh row too — the App's UPDATE follows its insert", async () => {
    await applySessionFacts({
      taskId: "sess_insert_cut",
      workspacePath: PROJECT_ROOT,
      title: "",
      lastOutcome: "interrupted",
      createdAt: T0,
      lastActivityAt: T0 + MINUTE_MS,
    });

    // The App inserts the normalized status through `writeRecord`, then runs
    // the same UPDATE on the new row, which stores the raw outcome. A fresh
    // row and an updated one must therefore end up identical.
    expect(row(db, "sess_insert_cut")).toMatchObject({
      task_status: "interrupted",
      cli_last_outcome: "interrupted",
      cli_title_source: "default",
      handoff_pending: 8,
    });
  });

  it("derives the title override and the parent on a fresh row, as on an updated one", async () => {
    await applySessionFacts({
      taskId: "sess_fresh_custom",
      workspacePath: PROJECT_ROOT,
      title: "用户改名",
      titleSource: "custom",
      parentSessionId: "sess_parent",
      createdAt: T0,
      lastActivityAt: T0 + MINUTE_MS,
    });

    // Both come from the UPDATE the App runs after its insert; the insert
    // alone would leave the override unmarked and the parent in meta only.
    expect(row(db, "sess_fresh_custom")).toMatchObject({
      title: "用户改名",
      title_overridden: 1,
      forked_from_task_id: "sess_parent",
    });
  });

  it("records an interrupted turn in the columns — meta status derives from cli_last_outcome", async () => {
    await seedSession("sess_cut", "");
    await applySessionFacts({
      taskId: "sess_cut",
      workspacePath: PROJECT_ROOT,
      title: "",
      lastOutcome: "interrupted",
      createdAt: T0,
      lastActivityAt: T0 + MINUTE_MS,
    });

    expect(row(db, "sess_cut")).toMatchObject({
      task_status: "interrupted",
      cli_last_outcome: "interrupted",
    });
    // The fact columns carry no meta_json write; the App's readPresentation
    // fallback (exercised by the presentation merge) maps interrupted to the
    // completed status enum — there is no "interrupted" value there.
    await applySessionPresentation(
      { taskId: "sess_cut", workspacePath: PROJECT_ROOT },
      {},
    );
    expect(metaOf("sess_cut")["status"]).toBe("completed");
  });

  it("records a failed turn as an error in the columns and the derived meta", async () => {
    await seedSession("sess_bad", "");
    await applySessionFacts({
      taskId: "sess_bad",
      workspacePath: PROJECT_ROOT,
      title: "",
      lastOutcome: "error",
      createdAt: T0,
      lastActivityAt: T0 + MINUTE_MS,
    });

    expect(row(db, "sess_bad")).toMatchObject({
      task_status: "error",
      cli_last_outcome: "error",
    });
    await applySessionPresentation(
      { taskId: "sess_bad", workspacePath: PROJECT_ROOT },
      {},
    );
    expect(metaOf("sess_bad")["status"]).toBe("error");
  });

  it("clears the handoff bookkeeping bit (4) on update and bit 1 on deletion", async () => {
    await seedSession("sess_handoff", "Seed title");
    db.prepare("UPDATE tasks SET handoff_pending = 15 WHERE task_id = ?").run("sess_handoff"); // 8|4|2|1

    await applySessionFacts({
      taskId: "sess_handoff",
      workspacePath: PROJECT_ROOT,
      title: "Changed",
      titleSource: "generated",
      createdAt: T0,
      lastActivityAt: T0 + MINUTE_MS,
    });
    // Bit 4 is consumed by every update; bit 1 only by a deletion summary.
    expect(row(db, "sess_handoff")["handoff_pending"]).toBe(11); // 8|2|1

    await applySessionFacts({
      taskId: "sess_handoff",
      workspacePath: PROJECT_ROOT,
      title: "Changed",
      titleSource: "generated",
      lastOutcome: "completed",
      createdAt: T0,
      lastActivityAt: T0 + 2 * MINUTE_MS,
      deleted: true,
    });
    expect(row(db, "sess_handoff")).toMatchObject({
      handoff_pending: 10, // 8|2
      deleted: 1,
      cli_deleted: 1,
    });
  });

  it("clears the title-handoff bit (2) when the custom title matches", async () => {
    await seedSession("sess_handoff2", "Seed title");
    db.prepare("UPDATE tasks SET handoff_pending = 15 WHERE task_id = ?").run("sess_handoff2");

    await applySessionFacts({
      taskId: "sess_handoff2",
      workspacePath: PROJECT_ROOT,
      title: "Seed title",
      titleSource: "custom",
      createdAt: T0,
      lastActivityAt: T0 + MINUTE_MS,
    });

    expect(row(db, "sess_handoff2")["handoff_pending"]).toBe(9); // 8|1
  });
});

describe("applySessionFacts on a pre-4.x index", () => {
  beforeEach(() => {
    openIndex(PRE_4X_DDL);
  });

  it("seeds a created session through the base column set", async () => {
    await expect(
      recordCreatedSession({
        taskId: "sess_legacy0",
        workspacePath: PROJECT_ROOT,
        title: "",
        createdAt: T0,
        updatedAt: T0,
        mode: "build",
        model: "acct/model",
      }),
    ).resolves.toBe(true);

    expect(row(db, "sess_legacy0")).toMatchObject({
      workspace_key: PROJECT_ROOT,
      title: "",
      mode: "build",
      model: "acct/model",
      created_at: T0,
      updated_at: T0,
    });
  });

  it("inserts a missing row through the base column set", async () => {
    await expect(
      applySessionFacts({
        taskId: "sess_legacy",
        workspacePath: PROJECT_ROOT,
        title: "Legacy title",
        lastOutcome: "completed",
        createdAt: T0,
        lastActivityAt: T0 + MINUTE_MS,
      }),
    ).resolves.toBe(true);

    expect(row(db, "sess_legacy")).toMatchObject({
      workspace_key: PROJECT_ROOT,
      title: "Legacy title",
      task_status: "completed",
      created_at: T0,
      updated_at: T0 + MINUTE_MS,
    });
  });

  it("updates an existing row without touching a user-pinned title", async () => {
    await applySessionFacts({
      taskId: "sess_legacy2",
      workspacePath: PROJECT_ROOT,
      title: "Auto title",
      createdAt: T0,
      lastActivityAt: T0,
    });
    await applySessionFacts({
      taskId: "sess_legacy2",
      workspacePath: PROJECT_ROOT,
      title: "My own name",
      titleSource: "custom",
      createdAt: T0,
      lastActivityAt: T0 + MINUTE_MS,
    });
    await applySessionFacts({
      taskId: "sess_legacy2",
      workspacePath: PROJECT_ROOT,
      title: "A later generated title",
      titleSource: "generated",
      lastOutcome: "completed",
      createdAt: T0,
      lastActivityAt: T0 + 2 * MINUTE_MS,
    });

    expect(row(db, "sess_legacy2")).toMatchObject({
      title: "My own name",
      title_overridden: 1,
      task_status: "completed",
      updated_at: T0 + 2 * MINUTE_MS,
    });
  });
});

describe("applySessionDeleted on the App's 4.x index", () => {
  beforeEach(() => {
    openIndex(APP_4X_DDL);
    seedProject(db);
  });

  it("tombstones the row (deleted + cli_deleted) and clears the delete handoff bit", async () => {
    await seedSession("sess_del", "Keep me");
    db.prepare("UPDATE tasks SET handoff_pending = handoff_pending | 1 WHERE task_id = ?").run(
      "sess_del",
    );

    await expect(applySessionDeleted("sess_del")).resolves.toBe(true);

    expect(row(db, "sess_del")).toMatchObject({
      deleted: 1,
      cli_deleted: 1,
      handoff_pending: 8,
      title: "Keep me",
      cli_title: "Keep me",
    });
    expect(appList(db, PROJECT_ROOT)).toEqual([]);
  });

  it("returns false for a session with no row", async () => {
    await expect(applySessionDeleted("sess_never_indexed")).resolves.toBe(false);
  });
});

describe("applySessionPresentation on the App's 4.x index", () => {
  beforeEach(() => {
    openIndex(APP_4X_DDL);
    seedProject(db);
  });

  it("merges the display fields into meta_json and the mode/model columns", async () => {
    await seedSession("sess_pres", "Original title");

    await expect(
      applySessionPresentation(
        { taskId: "sess_pres", workspacePath: PROJECT_ROOT },
        { mode: "yolo", model: "acct/model", thoughtLevel: "high" },
        "first prompt",
      ),
    ).resolves.toBe(true);

    expect(row(db, "sess_pres")).toMatchObject({
      mode: "yolo",
      model: "acct/model",
      searchable_text: "first prompt",
    });
    expect(metaOf("sess_pres")).toMatchObject({
      taskId: "sess_pres",
      title: "Original title",
      workspacePath: PROJECT_ROOT,
      createdAt: T0,
      updatedAt: T0,
      mode: "yolo",
      model: "acct/model",
      thoughtLevel: "high",
      provider: "glm",
    });
  });

  it("keeps the previous searchable text when no fresh index is supplied", async () => {
    await seedSession("sess_search", "Search me");
    await applySessionPresentation(
      { taskId: "sess_search", workspacePath: PROJECT_ROOT },
      {},
      "search body",
    );

    await applySessionPresentation(
      { taskId: "sess_search", workspacePath: PROJECT_ROOT },
      { mode: "build" },
    );

    expect(row(db, "sess_search")["searchable_text"]).toBe("search body");
  });

  it("caps the searchable text at the App's limit", async () => {
    await seedSession("sess_cap", "");
    const huge = "a".repeat(SEARCHABLE_TEXT_MAX_CHARS + 50_000);

    await applySessionPresentation(
      { taskId: "sess_cap", workspacePath: PROJECT_ROOT },
      {},
      huge,
    );

    expect(String(row(db, "sess_cap")["searchable_text"]).length).toBe(
      SEARCHABLE_TEXT_MAX_CHARS,
    );
  });

  it("returns false and writes nothing for a missing row", async () => {
    await expect(
      applySessionPresentation(
        { taskId: "sess_absent", workspacePath: PROJECT_ROOT },
        { mode: "yolo" },
      ),
    ).resolves.toBe(false);
    expect(rowCount(db, "sess_absent")).toBe(0);
  });
});

/**
 * Placement: a session started in a project SUBDIRECTORY must be created at
 * the project root (the App finds it by `session/list {workspace: row
 * workspace_path}` and refuses a session whose own directory differs —
 * `project.session-lineage-invalid`), with the subdirectory kept as an
 * additional directory.
 */
describe("placementForSession", () => {
  beforeEach(() => {
    openIndex(APP_4X_DDL);
    seedProject(db);
    seedProject(db, NESTED_PROJECT_ID, NESTED_ROOT);
  });

  it("rebases a subdirectory session onto the longest registered project root", async () => {
    const nested = path.join(NESTED_ROOT, "packages", "app");
    expect(await placementForSession(nested)).toEqual({
      workspace: NESTED_ROOT,
      additionalDirectory: nested,
      root: NESTED_ROOT,
    });
    // A directory that IS a root needs no rebase.
    expect(await placementForSession(PROJECT_ROOT)).toEqual({
      workspace: PROJECT_ROOT,
      root: PROJECT_ROOT,
    });
  });

  it("leaves a directory no project contains alone", async () => {
    expect(await placementForSession(OTHER_ROOT)).toEqual({
      workspace: OTHER_ROOT,
      root: OTHER_ROOT,
    });
    // A sibling that merely shares the root's prefix is not inside it.
    expect((await placementForSession(`${PROJECT_ROOT}-extra`)).workspace).toBe(
      `${PROJECT_ROOT}-extra`,
    );
  });
});

describe("renameSessionTask on the App's 4.x index", () => {
  beforeEach(() => {
    openIndex(APP_4X_DDL);
    seedProject(db);
  });

  it("pins a live row's title and keeps meta_json in sync", async () => {
    await seedSession("sess_ren", "Auto title");

    await expect(renameSessionTask("sess_ren", "  My own name  ")).resolves.toBe(true);

    expect(row(db, "sess_ren")).toMatchObject({
      title: "My own name",
      title_overridden: 1,
    });
    expect(metaOf("sess_ren")["title"]).toBe("My own name");
  });

  it("keeps the pinned title through a later generated fact, then yields to the backend's own custom echo", async () => {
    await seedSession("sess_ren2", "Auto title");
    await renameSessionTask("sess_ren2", "My own name");

    // The CLI has not echoed the rename yet: an in-flight generated summary
    // must not revert the user's title (the App's handoff bit 2 semantics).
    await applySessionFacts({
      taskId: "sess_ren2",
      workspacePath: PROJECT_ROOT,
      title: "A later generated title",
      titleSource: "generated",
      lastOutcome: "completed",
      createdAt: T0,
      lastActivityAt: T0 + MINUTE_MS,
    });
    expect(row(db, "sess_ren2")).toMatchObject({
      title: "My own name",
      title_overridden: 1,
      // The mirror still records what the CLI says; the DISPLAYED title is
      // `title` while title_overridden=1.
      cli_title: "A later generated title",
    });

    // The rename's own echo (same title, source custom) confirms it and
    // finishes the handoff.
    await applySessionFacts({
      taskId: "sess_ren2",
      workspacePath: PROJECT_ROOT,
      title: "My own name",
      titleSource: "custom",
      createdAt: T0,
      lastActivityAt: T0 + 2 * MINUTE_MS,
    });
    expect(row(db, "sess_ren2")).toMatchObject({
      title: "My own name",
      title_overridden: 1,
      cli_title: "My own name",
      cli_title_source: "custom",
      handoff_pending: 8,
    });
  });

  it("refuses to rename a tombstoned row", async () => {
    await seedSession("sess_rd", "old");
    await applySessionDeleted("sess_rd");

    await expect(renameSessionTask("sess_rd", "new name")).resolves.toBe(false);

    expect(row(db, "sess_rd")).toMatchObject({ title: "old", title_overridden: 0 });
  });
});
