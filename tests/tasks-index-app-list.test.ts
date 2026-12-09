/**
 * Regression tests for the App's (desktop >= 4.x) session-list visibility of
 * ACP-created sessions.
 *
 * History: upsertSessionTask inserted a tasks row whose identity and `cli_*`
 * mirror columns stayed NULL, but the App's list query requires
 * `cli_created_at IS NOT NULL` — the row was written, yet a session created
 * from an editor was listed only after an App relaunch (whose startup
 * migration completes such rows). Observed against the 4.2.0 bundle,
 * 2026-12-09.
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
  renameSessionTask,
  touchSessionTask,
  updateSessionTitle,
  upsertSessionTask,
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
const OTHER_ROOT = "/ws/not-a-project";
const PROJECT_ID = "proj-1";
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

function seedProject(db: InstanceType<typeof DatabaseSync>, projectId = PROJECT_ID): void {
  db.exec("INSERT OR IGNORE INTO hosts (host_id, kind) VALUES ('local', 'local')");
  db.prepare(
    "INSERT INTO projects (project_id, host_id, name, position, created_at, updated_at) " +
      "VALUES (?, 'local', ?, 0, ?, ?)",
  ).run(projectId, `project ${projectId}`, T0, T0);
  db.prepare(
    "INSERT INTO project_roots (project_id, root_path, position, is_primary) VALUES (?, ?, 0, 1)",
  ).run(projectId, PROJECT_ROOT);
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

describe("upsertSessionTask on the App's 4.x index", () => {
  beforeEach(() => {
    openIndex(APP_4X_DDL);
    seedProject(db);
  });

  it("admits the new row into the App's session list", async () => {
    await expect(
      upsertSessionTask({ workspaceKey: PROJECT_ROOT, taskId: "sess_new", title: "" }),
    ).resolves.toBe(true);

    expect(appList(db, PROJECT_ROOT)).toEqual(["sess_new"]);
    expect(row(db, "sess_new")).toMatchObject({
      host_id: "local",
      root_path: PROJECT_ROOT,
      project_id: PROJECT_ID,
      handoff_pending: 8,
      cli_title: "",
      cli_title_source: "default",
      cli_created_at: T0,
      cli_updated_at: T0,
      cli_last_outcome: "completed",
      cli_deleted: 0,
    });
  });

  it("leaves a row the App owns exactly as it was", async () => {
    seedAppRow(db, "sess_app");
    const before = row(db, "sess_app");

    await upsertSessionTask({ workspaceKey: PROJECT_ROOT, taskId: "sess_app", title: "bridge" });

    expect(row(db, "sess_app")).toEqual(before);
  });

  it("keeps project_id NULL for a workspace that is no project's root", async () => {
    await upsertSessionTask({ workspaceKey: OTHER_ROOT, taskId: "sess_orphan", title: "" });

    expect(row(db, "sess_orphan")).toMatchObject({
      host_id: "local",
      root_path: OTHER_ROOT,
      project_id: null,
    });
    expect(appList(db, OTHER_ROOT)).toEqual(["sess_orphan"]);
  });

  it("keeps project_id NULL when two live projects claim the same root", async () => {
    seedProject(db, "proj-2");

    await upsertSessionTask({ workspaceKey: PROJECT_ROOT, taskId: "sess_ambiguous", title: "" });

    expect(row(db, "sess_ambiguous")["project_id"]).toBeNull();
  });
});

describe("upsertSessionTask on a pre-4.x index", () => {
  beforeEach(() => {
    openIndex(PRE_4X_DDL);
  });

  it("still writes the row and stays quiet about the missing mirror columns", async () => {
    await expect(
      upsertSessionTask({ workspaceKey: PROJECT_ROOT, taskId: "sess_old", title: "t" }),
    ).resolves.toBe(true);

    const written = row(db, "sess_old");
    expect(written["workspace_key"]).toBe(PROJECT_ROOT);
    expect(written["title"]).toBe("t");
  });
});

describe("updateSessionTitle on the App's 4.x index", () => {
  beforeEach(() => {
    openIndex(APP_4X_DDL);
    seedProject(db);
  });

  it("moves the mirror the list shows along with the title", async () => {
    await upsertSessionTask({ workspaceKey: PROJECT_ROOT, taskId: "sess_titled", title: "" });

    await expect(
      updateSessionTitle("sess_titled", "Generated by the backend", "searchable"),
    ).resolves.toBe(true);

    const written = row(db, "sess_titled");
    expect(written["title"]).toBe("Generated by the backend");
    expect(written["cli_title"]).toBe("Generated by the backend");
    expect(JSON.parse(String(written["meta_json"])).title).toBe("Generated by the backend");
  });

  it("keeps the mirror off a title the user renamed", async () => {
    await upsertSessionTask({ workspaceKey: PROJECT_ROOT, taskId: "sess_renamed", title: "" });
    await renameSessionTask("sess_renamed", "My own name");
    const mirrorBefore = row(db, "sess_renamed")["cli_title"];

    await updateSessionTitle("sess_renamed", "A later generated title", "A later generated title");

    const written = row(db, "sess_renamed");
    expect(written["title"]).toBe("My own name");
    expect(written["title_overridden"]).toBe(1);
    expect(written["cli_title"]).toBe(mirrorBefore);
  });
});

describe("touchSessionTask on the App's 4.x index", () => {
  beforeEach(() => {
    openIndex(APP_4X_DDL);
    seedProject(db);
  });

  it("lifts the touched session to the top of the list at its real recency", async () => {
    await upsertSessionTask({ workspaceKey: PROJECT_ROOT, taskId: "sess_first", title: "first" });
    vi.setSystemTime(T0 + MINUTE_MS);
    await upsertSessionTask({ workspaceKey: PROJECT_ROOT, taskId: "sess_second", title: "second" });
    expect(appList(db, PROJECT_ROOT)).toEqual(["sess_second", "sess_first"]);

    vi.setSystemTime(T0 + 10 * MINUTE_MS);
    await expect(touchSessionTask("sess_first", "completed")).resolves.toBe(true);

    expect(appList(db, PROJECT_ROOT)).toEqual(["sess_first", "sess_second"]);
    const meta = JSON.parse(String(row(db, "sess_first")["meta_json"]));
    expect(row(db, "sess_first")).toMatchObject({
      updated_at: T0 + 10 * MINUTE_MS,
      cli_updated_at: T0 + 10 * MINUTE_MS,
      task_status: "completed",
      cli_last_outcome: "completed",
    });
    expect(meta.status).toBe("completed");
    expect(meta.updatedAt).toBe(T0 + 10 * MINUTE_MS);
  });

  it("records an interrupted turn in the columns only — meta_json.status has no such value", async () => {
    await upsertSessionTask({ workspaceKey: PROJECT_ROOT, taskId: "sess_cut", title: "" });

    await touchSessionTask("sess_cut", "interrupted");

    expect(row(db, "sess_cut")).toMatchObject({
      task_status: "interrupted",
      cli_last_outcome: "interrupted",
    });
    expect(JSON.parse(String(row(db, "sess_cut")["meta_json"])).status).toBe("completed");
  });

  it("records a failed turn as an error in both places", async () => {
    await upsertSessionTask({ workspaceKey: PROJECT_ROOT, taskId: "sess_bad", title: "" });

    await touchSessionTask("sess_bad", "error");

    expect(row(db, "sess_bad")).toMatchObject({
      task_status: "error",
      cli_last_outcome: "error",
    });
    expect(JSON.parse(String(row(db, "sess_bad")["meta_json"])).status).toBe("error");
  });

  it("is a no-op for an unknown or a deleted session", async () => {
    await upsertSessionTask({ workspaceKey: PROJECT_ROOT, taskId: "sess_gone", title: "" });
    db.prepare("UPDATE tasks SET deleted = 1 WHERE task_id = ?").run("sess_gone");
    const before = row(db, "sess_gone");

    await expect(touchSessionTask("sess_never_indexed", "completed")).resolves.toBe(false);
    await expect(touchSessionTask("sess_gone", "completed")).resolves.toBe(false);

    expect(row(db, "sess_gone")).toEqual(before);
  });
});
