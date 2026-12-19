/**
 * Regression tests for tasks-index session sync, run against the real
 * `node:sqlite` on the App's 4.2.0 schema.
 *
 * History: tasks-index originally mirrored the Python sqlite3 API
 * (con.run(sql, ...params) / con.get(sql, ...params)), but Node's node:sqlite
 * DatabaseSync has NO run/get methods — only prepare(sql) returns a
 * StatementSync with .run(...)/.get(...). The wrong API threw TypeError, which
 * the try/catch swallowed to `false` and the quiet-by-default log() hid, so
 * session sync silently no-op'd for every ACP session.
 *
 * The previous version of this file injected a hand-written fake keyed on the
 * production SQL text and re-implemented each statement inside the fake — it
 * asserted its own translation, not the SQL (NULL/coalesce/max/PK semantics).
 * The production statements now run for real: the only thing mocked is the
 * DatabaseSync constructor, so SQLITE_BUSY contention can be simulated at
 * open time the way the App's Electron host produces it.
 */

import { mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  deleteTaskRows,
  hiddenTaskIds,
  isSelectableWorkspace,
  isTaskDeleted,
  isTitleOverridden,
  listKnownWorkspaces,
  overriddenTaskTitles,
  readTaskTitle,
  recordCreatedSession,
  renameSessionTask,
  retireTasks,
  reviveTombstonesOnActivity,
  softDeleteTask,
  softDeleteWorkspaceTasks,
  taskWorkspacePath,
  workspaceTaskIds,
} from "../src/tasks-index.js";
import { ZCODE_CREDS_PATH, zcodeHomeDir } from "../src/utils.js";

// vite would try to resolve a static `node:sqlite` import as a file — the
// require() escape answers the id with the REAL module; only the constructor
// is wrapped so a test can make it throw SQLITE_BUSY before opening.
const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

/** How many upcoming DatabaseSync constructions throw a busy error first. */
let busyTimes = 0;

vi.mock("node:sqlite", async () => {
  const { createRequire } = await import("node:module");
  const real = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  class DatabaseSync extends real.DatabaseSync {
    constructor(...args: ConstructorParameters<typeof real.DatabaseSync>) {
      // SQLITE_BUSY can surface at open time when the App's Electron host
      // holds the file; the production retry loop must back off and reopen.
      if (busyTimes > 0) {
        busyTimes--;
        throw new Error("database is locked");
      }
      super(...args);
    }
  }
  return { DatabaseSync };
});

// tasks-index.ts derives this same path next to config.json under the
// hermetic HOME (tests/setup/hermetic-home.ts).
const DB_PATH = path.join(path.dirname(ZCODE_CREDS_PATH), "tasks-index.sqlite");
const T0 = 1_797_000_000_000;

/** The App's 4.2.0 DDL: the columns these statements read and write. */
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

let db: InstanceType<typeof DatabaseSync>;

function row(taskId: string): Record<string, unknown> {
  return db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as Record<string, unknown>;
}

function rowCount(taskId: string): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_id = ?").get(taskId) as {
    n: number;
  }).n;
}

/** Seed a session row through the production create path. */
async function seedSession(taskId: string, workspacePath = "/ws", title = ""): Promise<void> {
  await recordCreatedSession({
    taskId,
    workspacePath,
    title,
    createdAt: T0,
    updatedAt: T0,
    mode: "build",
  });
}

beforeEach(() => {
  busyTimes = 0;
  mkdirSync(path.dirname(DB_PATH), { recursive: true });
  db = new DatabaseSync(DB_PATH);
  db.exec(APP_4X_DDL);
});

afterEach(() => {
  db?.close();
  rmSync(DB_PATH, { force: true });
  vi.useRealTimers();
});

describe("tasks-index sqlite busy contention", () => {
  it("retries on SQLITE_BUSY and writes once contention clears", async () => {
    // Prime the module's cached DatabaseSync first: the loader's dynamic
    // import resolves through a macrotask, which fake timers would strand.
    await hiddenTaskIds();
    // Two short backoffs (200ms, 400ms) let the App's transaction commit.
    busyTimes = 2;
    vi.useFakeTimers();
    try {
      const p = recordCreatedSession({
        taskId: "sess_busy",
        workspacePath: "/ws",
        title: "after contention",
        createdAt: T0,
        updatedAt: T0,
        mode: "build",
      });
      await vi.advanceTimersByTimeAsync(1000);
      await expect(p).resolves.toBe(true);
      expect(row("sess_busy")["title"]).toBe("after contention");
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up and returns false when busy persists past retries", async () => {
    // All 3 attempts hit busy → surface as a visible failure (warn), but
    // never throw into session/create.
    busyTimes = 99;
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const p = recordCreatedSession({
        taskId: "sess_busy_forever",
        workspacePath: "/ws",
        title: "never lands",
        createdAt: T0,
        updatedAt: T0,
        mode: "build",
      });
      await vi.advanceTimersByTimeAsync(2000);
      await expect(p).resolves.toBe(false);
      expect(rowCount("sess_busy_forever")).toBe(0);
      // warn() writes to stderr — the skipped message must be visible so the
      // failure is diagnosable (it was previously hidden behind ZCODE_ACP_DEBUG).
      const out = warnSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(out).toMatch(/tasks-index sync skipped/i);
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("softDeleteTask", () => {
  it("flips deleted=1 on an existing row and keeps its title/overrides", async () => {
    await seedSession("sess_d1", "/ws", "real title");
    db.prepare("UPDATE tasks SET title_overridden = 1 WHERE task_id = ?").run("sess_d1");

    const ok = await softDeleteTask({ taskId: "sess_d1", workspacePath: "/ws" });

    expect(ok).toBe(true);
    expect(row("sess_d1")).toMatchObject({
      deleted: 1,
      title: "real title",
      title_overridden: 1,
    });
  });

  it("inserts a born-tombstoned row for a session that never had one", async () => {
    const ok = await softDeleteTask({
      taskId: "sess_legacy",
      workspacePath: "/old/proj",
      title: "legacy session",
    });

    expect(ok).toBe(true);
    expect(rowCount("sess_legacy")).toBe(1);
    expect(row("sess_legacy")).toMatchObject({
      deleted: 1,
      title: "legacy session",
      task_status: "completed",
      // The workspace attribution lets a later project delete sweep it up.
      workspace_path: "/old/proj",
    });
  });

  it("defaults the tombstone title when none is given", async () => {
    await softDeleteTask({ taskId: "sess_notitle", workspacePath: "/ws" });

    expect(row("sess_notitle")["title"]).toBe("deleted session");
  });

  it("does not duplicate a row whose workspace_key spells differently", async () => {
    // A desktop-created row may key the workspace differently than the
    // deleting bridge's projectCwd(); the existence probe must keep the
    // tombstone a flip on the REAL row, not a second INSERT.
    await seedSession("sess_dk", "/real/key", "t");

    const ok = await softDeleteTask({ taskId: "sess_dk", workspacePath: "/other/cwd" });

    expect(ok).toBe(true);
    expect(rowCount("sess_dk")).toBe(1);
    expect(row("sess_dk")).toMatchObject({ deleted: 1, workspace_key: "/real/key" });
  });

  it("is idempotent — a second delete succeeds and keeps the row single", async () => {
    await seedSession("sess_d2", "/ws", "t");
    await softDeleteTask({ taskId: "sess_d2", workspacePath: "/ws" });
    const firstAt = row("sess_d2")["updated_at"] as number;

    const ok = await softDeleteTask({ taskId: "sess_d2", workspacePath: "/ws" });

    expect(ok).toBe(true);
    expect(rowCount("sess_d2")).toBe(1);
    expect(row("sess_d2")["deleted"]).toBe(1);
    // The existence probe did not reset the row; only the UPDATE's
    // updated_at refresh may differ.
    expect(row("sess_d2")["updated_at"] as number).toBeGreaterThanOrEqual(firstAt);
  });
});

describe("softDeleteWorkspaceTasks", () => {
  it("flips every non-deleted row of the workspace and returns the count", async () => {
    await seedSession("s1", "/proj");
    await seedSession("s2", "/proj");
    await seedSession("s3", "/other");

    const flipped = await softDeleteWorkspaceTasks("/proj");

    expect(flipped).toBe(2);
    expect(row("s1")["deleted"]).toBe(1);
    expect(row("s2")["deleted"]).toBe(1);
    // Other workspaces untouched.
    expect(row("s3")["deleted"]).toBe(0);
  });

  it("is idempotent — already-deleted rows are not counted again", async () => {
    await seedSession("s1", "/proj");
    await softDeleteWorkspaceTasks("/proj");

    expect(await softDeleteWorkspaceTasks("/proj")).toBe(0);
  });
});

describe("reviveTombstonesOnActivity", () => {
  it("revives the whole workspace when every row is hidden (project reopen)", async () => {
    await seedSession("s1", "/proj");
    await seedSession("s2", "/proj");
    await seedSession("s3", "/other");
    await softDeleteWorkspaceTasks("/proj");
    await softDeleteTask({ taskId: "s3", workspacePath: "/other" });

    // Touching ANY one conversation of the deleted project revives all of
    // them — reopening a project must bring it back whole.
    const revived = await reviveTombstonesOnActivity({ taskId: "s1", workspacePath: "/proj" });

    expect(revived).toBe(2);
    expect(row("s1")["deleted"]).toBe(0);
    expect(row("s2")["deleted"]).toBe(0);
    // Other workspaces keep their tombstones.
    expect(row("s3")["deleted"]).toBe(1);
  });

  it("revives nothing project-wide while a visible row remains", async () => {
    await seedSession("s_live", "/proj");
    await seedSession("s_gone", "/proj");
    await softDeleteTask({ taskId: "s_gone", workspacePath: "/proj" });

    // Individually deleted sessions of an ACTIVE project stay deleted…
    const revived = await reviveTombstonesOnActivity({
      taskId: "unrelated",
      workspacePath: "/proj",
    });

    expect(revived).toBe(0);
    expect(row("s_gone")["deleted"]).toBe(1);
  });

  it("revives a single used session by task id", async () => {
    await seedSession("s_used", "/proj");
    await seedSession("s_idle", "/proj");
    await softDeleteWorkspaceTasks("/proj");
    // A visible row elsewhere in the workspace suppresses the project-wide
    // branch; only the USED session comes back.
    db.prepare("UPDATE tasks SET deleted = 0 WHERE task_id = ?").run("s_idle");

    const revived = await reviveTombstonesOnActivity({ taskId: "s_used", workspacePath: "/proj" });

    expect(revived).toBe(1);
    expect(row("s_used")["deleted"]).toBe(0);
  });

  it("never revives archived rows (the desktop's own marker)", async () => {
    await seedSession("s_arch", "/proj");
    await seedSession("s_del", "/proj");
    await softDeleteWorkspaceTasks("/proj");
    db.prepare("UPDATE tasks SET archived = 1 WHERE task_id = ?").run("s_arch");

    const revived = await reviveTombstonesOnActivity({ workspacePath: "/proj" });

    expect(revived).toBe(1);
    expect(row("s_del")["deleted"]).toBe(0);
    // Archived stays archived AND deleted — un-deleting would not unhide it.
    expect(row("s_arch")["archived"]).toBe(1);
    expect(row("s_arch")["deleted"]).toBe(1);
  });

  it("is idempotent — a second touch revives nothing", async () => {
    await seedSession("s1", "/proj");
    await softDeleteWorkspaceTasks("/proj");

    expect(await reviveTombstonesOnActivity({ workspacePath: "/proj" })).toBe(1);
    expect(await reviveTombstonesOnActivity({ workspacePath: "/proj" })).toBe(0);
  });

  it("probeGone splits a mass revival: gone ids retire, stored ids revive (#376)", async () => {
    await seedSession("s_kept", "/proj");
    await seedSession("s_purged", "/proj");
    await seedSession("s_softdel", "/proj");
    await softDeleteWorkspaceTasks("/proj");

    const probed: string[][] = [];
    const revived = await reviveTombstonesOnActivity({
      workspacePath: "/proj",
      probeGone: async (ids) => {
        probed.push([...ids]);
        // Upstream dropped s_purged's bytes and soft-deleted s_softdel —
        // resume refuses both, so both retire.
        return new Set(["s_purged", "s_softdel"]);
      },
    });

    expect(probed).toEqual([["s_kept", "s_purged", "s_softdel"]]);
    expect(revived).toBe(1);
    expect(row("s_kept")["deleted"]).toBe(0);
    expect(row("s_kept")["archived"]).toBe(0);
    // Retired rows keep deleted=1 AND gain archived=1 — hidden forever,
    // never revived again, and the hub's deleted-resume guard still fires.
    expect(row("s_purged")).toMatchObject({ deleted: 1, archived: 1 });
    expect(row("s_softdel")).toMatchObject({ deleted: 1, archived: 1 });
    // Still hidden from every listing.
    expect((await hiddenTaskIds()).size).toBe(2);
  });

  it("probeGone throwing degrades to the blind revival (no verdict)", async () => {
    await seedSession("s1", "/proj");
    await softDeleteWorkspaceTasks("/proj");

    const revived = await reviveTombstonesOnActivity({
      workspacePath: "/proj",
      probeGone: async () => {
        throw new Error("probe boom");
      },
    });

    expect(revived).toBe(1);
    expect(row("s1")["deleted"]).toBe(0);
  });

  it("probeGone is not consulted while a visible row remains (common path costs nothing)", async () => {
    await seedSession("s_live", "/proj");
    await seedSession("s_tomb", "/proj");
    await softDeleteTask({ taskId: "s_tomb", workspacePath: "/proj" });

    let probed = 0;
    const revived = await reviveTombstonesOnActivity({
      workspacePath: "/proj",
      probeGone: async () => {
        probed++;
        return new Set<string>();
      },
    });

    expect(probed).toBe(0);
    expect(revived).toBe(0);
    expect(row("s_tomb")["deleted"]).toBe(1);
  });

  it("the task-scope flip skips retired rows even when the id is used directly", async () => {
    await seedSession("s_retired", "/proj");
    await softDeleteTask({ taskId: "s_retired", workspacePath: "/proj" });
    expect(await retireTasks(["s_retired"])).toBe(1);

    // A direct "use" of the retired id flips nothing — the row must not
    // degrade into a deleted=0+archived=1 pseudo-user-archive.
    const revived = await reviveTombstonesOnActivity({ taskId: "s_retired" });

    expect(revived).toBe(0);
    expect(row("s_retired")).toMatchObject({ deleted: 1, archived: 1 });
  });
});

describe("retireTasks / deleteTaskRows / taskWorkspacePath / workspaceTaskIds (#376)", () => {
  it("retireTasks only touches tombstoned rows — live rows keep their flags", async () => {
    await seedSession("s_live", "/ws");
    await seedSession("s_tomb", "/ws");
    await softDeleteTask({ taskId: "s_tomb", workspacePath: "/ws" });

    expect(await retireTasks(["s_live", "s_tomb", "absent_id"])).toBe(1);
    expect(row("s_live")).toMatchObject({ archived: 0, deleted: 0 });
    expect(row("s_tomb")).toMatchObject({ archived: 1, deleted: 1 });
  });

  it("deleteTaskRows removes the rows outright (hard-delete success path)", async () => {
    await seedSession("s1", "/ws");
    await seedSession("s2", "/ws");

    expect(await deleteTaskRows(["s1", "absent_id"])).toBe(1);
    expect(rowCount("s1")).toBe(0);
    expect(rowCount("s2")).toBe(1);
  });

  it("taskWorkspacePath reads the recorded workspace, null when absent", async () => {
    await seedSession("s1", "/recorded/ws");

    expect(await taskWorkspacePath("s1")).toBe("/recorded/ws");
    expect(await taskWorkspacePath("never_created")).toBeNull();
  });

  it("workspaceTaskIds lists every id of the workspace regardless of flags", async () => {
    await seedSession("s_live", "/proj");
    await seedSession("s_tomb", "/proj");
    await seedSession("s_x", "/other");
    await softDeleteTask({ taskId: "s_tomb", workspacePath: "/proj" });

    const ids = await workspaceTaskIds("/proj");

    expect(ids.sort()).toEqual(["s_live", "s_tomb"]);
  });
});

describe("hiddenTaskIds / isTaskDeleted", () => {
  it("collects deleted AND archived rows (desktop archive hides too)", async () => {
    await seedSession("s_del", "/ws");
    await seedSession("s_arch", "/ws");
    await seedSession("s_live", "/ws");
    await softDeleteTask({ taskId: "s_del", workspacePath: "/ws" });
    db.prepare("UPDATE tasks SET archived = 1 WHERE task_id = ?").run("s_arch");

    const hidden = await hiddenTaskIds();

    expect(hidden.has("s_del")).toBe(true);
    expect(hidden.has("s_arch")).toBe(true);
    expect(hidden.has("s_live")).toBe(false);
    expect(hidden.size).toBe(2);
  });

  it("isTaskDeleted: true only for deleted rows, false for absent ones", async () => {
    await seedSession("s_ok", "/ws");
    await softDeleteTask({ taskId: "s_gone", workspacePath: "/ws" });
    // An ARCHIVED row is hidden but not deleted — resume may still refuse
    // there, but the tombstone predicate itself must stay precise.
    await seedSession("s_arch2", "/ws");
    db.prepare("UPDATE tasks SET archived = 1 WHERE task_id = ?").run("s_arch2");

    expect(await isTaskDeleted("s_gone")).toBe(true);
    expect(await isTaskDeleted("s_ok")).toBe(false);
    expect(await isTaskDeleted("s_arch2")).toBe(false);
    // Absent row: unknown ≠ deleted (bogus resume ids keep their honest window).
    expect(await isTaskDeleted("never_created")).toBe(false);
  });
});

describe("renameSessionTask", () => {
  it("refuses to rename a deleted row (tombstone stays sticky)", async () => {
    await seedSession("sess_rd", "/ws", "old");
    await softDeleteTask({ taskId: "sess_rd", workspacePath: "/ws" });

    const ok = await renameSessionTask("sess_rd", "new name");

    expect(ok).toBe(false);
    expect(row("sess_rd")).toMatchObject({ title: "old", title_overridden: 0 });
  });

  it("renames normally on a live row", async () => {
    await seedSession("sess_rn", "/ws", "old");

    const ok = await renameSessionTask("sess_rn", "new name");

    expect(ok).toBe(true);
    expect(row("sess_rn")).toMatchObject({ title: "new name", title_overridden: 1 });
  });

  it("truncates to 80 characters and rejects blank titles", async () => {
    await seedSession("sess_long", "/ws", "old");

    expect(await renameSessionTask("sess_long", "x".repeat(120))).toBe(true);
    expect(String(row("sess_long")["title"])).toHaveLength(80);

    expect(await renameSessionTask("sess_long", "   ")).toBe(false);
    expect(String(row("sess_long")["title"])).toHaveLength(80);
  });
});

describe("readTaskTitle / isTitleOverridden", () => {
  it("returns the durable user rename (title + overridden pin)", async () => {
    await seedSession("sess_pin", "/ws", "auto");
    await renameSessionTask("sess_pin", "my name");

    expect(await readTaskTitle("sess_pin")).toEqual({ title: "my name", overridden: true });
    expect(await isTitleOverridden("sess_pin")).toBe(true);
  });

  it("returns an unpinned auto title as overridden:false", async () => {
    await seedSession("sess_auto", "/ws", "auto");

    expect(await readTaskTitle("sess_auto")).toEqual({ title: "auto", overridden: false });
    expect(await isTitleOverridden("sess_auto")).toBe(false);
  });

  it("null for a deleted row or an absent row", async () => {
    await seedSession("sess_del_r", "/ws", "x");
    await softDeleteTask({ taskId: "sess_del_r", workspacePath: "/ws" });

    expect(await readTaskTitle("sess_del_r")).toBeNull();
    expect(await readTaskTitle("never_created")).toBeNull();
  });
});

describe("overriddenTaskTitles", () => {
  it("maps only visible user-renamed rows", async () => {
    await seedSession("s_ov1", "/ws", "auto1");
    await seedSession("s_ov2", "/ws", "auto2");
    await seedSession("s_plain", "/ws", "auto3");
    await seedSession("s_ovdel", "/ws", "auto4");
    await renameSessionTask("s_ov1", "name one");
    await renameSessionTask("s_ov2", "name two");
    await renameSessionTask("s_ovdel", "deleted rename");
    await softDeleteTask({ taskId: "s_ovdel", workspacePath: "/ws" });

    const map = await overriddenTaskTitles();

    expect(map.get("s_ov1")).toBe("name one");
    expect(map.get("s_ov2")).toBe("name two");
    expect(map.has("s_plain")).toBe(false);
    expect(map.has("s_ovdel")).toBe(false);
  });
});

describe("isSelectableWorkspace / listKnownWorkspaces", () => {
  it("rejects degenerate, temp and ZCode data roots; accepts a real project dir", () => {
    expect(isSelectableWorkspace("")).toBe(false);
    expect(isSelectableWorkspace("/")).toBe(false);
    expect(isSelectableWorkspace("/tmp")).toBe(false);
    expect(isSelectableWorkspace(path.join(tmpdir(), "project"))).toBe(false);
    expect(isSelectableWorkspace(path.join(zcodeHomeDir(), "v2"))).toBe(false);
    // A moved/deleted project disappears from the list.
    expect(isSelectableWorkspace(path.join(process.cwd(), "no-such-dir"))).toBe(false);
    expect(isSelectableWorkspace(process.cwd())).toBe(true);
  });

  it("lists workspaces with visible rows and filters unresolvable paths", async () => {
    await seedSession("s_known", process.cwd(), "known");
    await seedSession("s_unknown", "/no/such/workspace", "unknown");
    await seedSession("s_hidden", process.cwd(), "hidden");
    await softDeleteTask({ taskId: "s_hidden", workspacePath: process.cwd() });

    expect(await listKnownWorkspaces()).toEqual([
      { workspacePath: process.cwd(), sessions: 1, lastActive: T0 },
    ]);
  });
});
