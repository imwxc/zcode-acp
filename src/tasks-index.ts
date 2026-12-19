/**
 * ZCode App tasks-index sync: let the App UI see ACP-created sessions.
 *
 * The ZCode App's session list reads from `~/.zcode/v2/tasks-index.sqlite`
 * (the `tasks` table), NOT from the CLI's `~/.zcode/cli/db/db.sqlite`. These
 * are independent stores — the App's Electron host maintains tasks-index; the
 * headless app-server (which we drive) writes only to cli/db.
 *
 * The App's own pipeline has two halves, and this module reproduces both:
 *
 *   - FACTS — the host subscribes to the backend's `sessions-index/<workspace>`
 *     topic and mirrors each summary through `applyCliFacts`
 *     (title/titleSource, createdAt/lastActivityAt, lastOutcome, parent, ...).
 *     `applySessionFacts`/`applySessionDeleted` are that mirror's port; the
 *     authoritative stream is fed in by app-session-mirror.ts.
 *   - PRESENTATION — a snapshot read (`session/read`) yields the display
 *     fields (`mode/model/thoughtLevel/lastError/target`) plus the message
 *     text index; `applySessionPresentation` is `updateTaskPresentation`'s
 *     port, and `recordCreatedSession` seeds a fresh session's row with the
 *     values its create snapshot already carries.
 *
 * Best-effort side-channel: failures (locked DB, schema drift) are logged and
 * swallowed so they never break session traffic.
 */

import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import path from "node:path";

import { warn, zcodeHomeDir, ZCODE_CREDS_PATH } from "./utils.js";

// Precise DatabaseSync constructor type from @types/node, captured without a
// runtime import (type position only). node:sqlite's API is prepared-statement
// based: con.prepare(sql) → StatementSync with .run(...)/.get(...); the
// DatabaseSync instance itself has NO .run/.get methods.
type DatabaseSyncCtor = (typeof import("node:sqlite"))["DatabaseSync"];

/**
 * Dynamically load `node:sqlite` (Node ≥ 22). On older Node the import fails;
 * callers degrade gracefully (tasks-index sync is best-effort). We cache the
 * loaded class so repeated calls don't re-import.
 */
let DatabaseSync: DatabaseSyncCtor | null | undefined;

async function loadSqlite(): Promise<DatabaseSyncCtor | null> {
  if (DatabaseSync !== undefined) return DatabaseSync;
  try {
    // node:sqlite ships with Node ≥ 22 (experimental on 22.x — may need
    // --experimental-sqlite on some builds; the catch below covers that).
    const mod = (await import("node:sqlite")) as {
      DatabaseSync: DatabaseSyncCtor;
    };
    DatabaseSync = mod.DatabaseSync;
  } catch {
    try {
      // Vite intercepts dynamic imports of this experimental Node builtin.
      DatabaseSync = (
        createRequire(import.meta.url)("node:sqlite") as {
          DatabaseSync: DatabaseSyncCtor;
        }
      ).DatabaseSync;
    } catch {
      DatabaseSync = null;
    }
  }
  return DatabaseSync;
}

/** tasks-index.sqlite sits next to config.json under ~/.zcode/v2/. */
const TASKS_INDEX_PATH = path.join(path.dirname(ZCODE_CREDS_PATH), "tasks-index.sqlite");

/**
 * Detect a SQLite "database is locked" / "busy" error. node:sqlite surfaces
 * SQLITE_BUSY (code 5) and SQLITE_LOCKED (code 6) as an Error whose message is
 * SQLite's standard phrase — verified against a real node:sqlite v22 throw:
 *   `Error: database is locked`, code `ERR_SQLITE_ERROR`.
 * We match the full phrase rather than the bare word "busy" / "locked" so a
 * filesystem path that happens to contain those words (e.g. `/Users/busy_bee/`)
 * inside a different error message can't trigger a false-positive retry.
 */
function isBusyError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /database is (busy|locked)/i.test(msg);
}

/** Promise-based sleep (best-effort retry backoff). */
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export interface PurgeTaskSnapshot {
  taskId: string;
  createdAt: number;
  updatedAt: number;
}

export interface PurgeTaskIdentity {
  sessionId: string;
  workspacePath: string;
  createdAt: number;
  projectionUpdatedAt: number;
}

export interface PurgeIndexProof {
  sessionId: string;
  row?: PurgeTaskSnapshot;
  requireTombstone?: "deleted" | "retired";
  dirtyRows?: ReturnType<typeof readLegacyPurgeRows>;
  cleanupAllowed?: false;
}

interface PurgeIndexRow extends PurgeTaskSnapshot {
  workspacePath: string;
  deleted: number;
  archived: number;
}

type TaskWorkspaceCheck =
  | ({ status: "ok" } & PurgeIndexRow)
  | { status: "missing" | "mismatch" | "ambiguous" }
  | { status: "unavailable"; error: string };

export type PurgeProjection =
  | { status: "committed" | "already_applied"; identity: PurgeTaskIdentity; retiredByPurge?: true }
  | { status: "missing" | "attribution_conflict" | "unavailable" };

const PURGE_INDEX_COLUMNS =
  "task_id AS taskId, workspace_path AS workspacePath, " +
  "created_at AS createdAt, updated_at AS updatedAt, deleted, archived";

function isPurgeIndexTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function hasPurgeIdentity(row: PurgeTaskSnapshot): boolean {
  return isPurgeIndexTimestamp(row.createdAt) && isPurgeIndexTimestamp(row.updatedAt);
}

async function withPurgeIndex<T>(
  dbPath: string,
  write: boolean,
  fn: (db: InstanceType<DatabaseSyncCtor>) => T,
): Promise<T> {
  const Sqlite = await loadSqlite();
  if (!Sqlite) throw new Error("node:sqlite unavailable");
  for (const backoff of [20, 40, 80, 160, 0]) {
    let db: InstanceType<DatabaseSyncCtor> | undefined;
    try {
      // SQLite's URI mode fails if the index disappeared before open.
      db = new Sqlite(purgeIndexUri(dbPath, write), { readOnly: !write });
      db.exec("PRAGMA busy_timeout=50");
      if (write) db.exec("BEGIN IMMEDIATE");
      const result = fn(db);
      if (write) db.exec("COMMIT");
      return result;
    } catch (e) {
      if (!backoff || !isBusyError(e)) throw e;
    } finally {
      db?.close(); // Rolls back a transaction that threw.
    }
    await sleep(backoff);
  }
  throw new Error("tasks index unavailable");
}

export function purgeIndexUri(dbPath: string = TASKS_INDEX_PATH, write = true): string {
  const uri = pathToFileURL(dbPath);
  uri.searchParams.set("mode", write ? "rw" : "ro");
  return uri.href;
}

function taskWorkspaceCheck(
  rows: PurgeIndexRow[],
  workspacePath: string,
): Exclude<TaskWorkspaceCheck, { status: "unavailable" }> {
  if (rows.length === 0) return { status: "missing" };
  if (rows.length !== 1) return { status: "ambiguous" };
  const row = rows[0]!;
  return row.workspacePath === workspacePath && hasPurgeIdentity(row)
    ? { ...row, status: "ok" }
    : { status: "mismatch" };
}

export async function verifyUniqueTaskWorkspace(
  sessionId: string,
  workspacePath: string,
  dbPath: string = TASKS_INDEX_PATH,
): Promise<TaskWorkspaceCheck> {
  try {
    return await withPurgeIndex(dbPath, false, (db) =>
      taskWorkspaceCheck(
        db
          .prepare("SELECT " + PURGE_INDEX_COLUMNS + " FROM tasks WHERE task_id=?")
          .all(sessionId) as unknown as PurgeIndexRow[],
        workspacePath,
      ),
    );
  } catch (error) {
    return { status: "unavailable", error: String(error) };
  }
}

export async function snapshotWorkspaceTasks(
  workspacePath: string,
  dbPath: string = TASKS_INDEX_PATH,
): Promise<
  | { status: "ok"; rows: Array<PurgeTaskSnapshot & { uniquelyOwned: boolean }> }
  | { status: "unavailable"; error: string }
> {
  try {
    const rows = await withPurgeIndex(
      dbPath,
      false,
      (db) =>
        db
          .prepare(
            "SELECT task_id AS taskId, created_at AS createdAt, updated_at AS updatedAt, " +
              "(SELECT count(*) FROM tasks WHERE task_id=t.task_id)=1 AS uniquelyOwned " +
              "FROM tasks t WHERE workspace_path=? ORDER BY updated_at DESC, task_id",
          )
          .all(workspacePath) as unknown as Array<PurgeTaskSnapshot & { uniquelyOwned: number }>,
    );
    return {
      status: "ok",
      rows: rows.map((row) => ({
        ...row,
        uniquelyOwned: row.uniquelyOwned === 1 && hasPurgeIdentity(row),
      })),
    };
  } catch (error) {
    return { status: "unavailable", error: String(error) };
  }
}

export function projectPurgeTask(
  db: InstanceType<DatabaseSyncCtor>,
  target: PurgeTaskSnapshot,
  workspacePath: string,
  table: "tasks" | "purge_index.tasks",
): PurgeProjection {
  const row = taskWorkspaceCheck(
    db
      .prepare("SELECT " + PURGE_INDEX_COLUMNS + " FROM " + table + " WHERE task_id=?")
      .all(target.taskId) as unknown as PurgeIndexRow[],
    workspacePath,
  );
  if (row.status === "missing") return { status: "missing" };
  if (
    row.status !== "ok" ||
    row.createdAt !== target.createdAt ||
    row.updatedAt !== target.updatedAt
  ) {
    return { status: "attribution_conflict" };
  }
  const alreadyApplied = row.deleted === 1 && row.archived === 1;
  if (!alreadyApplied)
    db.prepare(
      "UPDATE " + table + " SET deleted=1, archived=1 WHERE task_id=? AND workspace_path=?",
    ).run(target.taskId, workspacePath);
  return {
    status: alreadyApplied ? "already_applied" : "committed",
    ...(row.archived === 0 && { retiredByPurge: true }),
    identity: {
      sessionId: target.taskId,
      workspacePath,
      createdAt: row.createdAt,
      projectionUpdatedAt: row.updatedAt,
    },
  };
}

export async function markTasksPurgeQueued(
  targets: readonly PurgeTaskSnapshot[],
  workspacePath: string,
  dbPath: string = TASKS_INDEX_PATH,
): Promise<Map<string, PurgeProjection>> {
  if (!targets.length) return new Map();
  try {
    return await withPurgeIndex(
      dbPath,
      true,
      (db) =>
        new Map(
          targets.map((target) => [
            target.taskId,
            projectPurgeTask(db, target, workspacePath, "tasks"),
          ]),
        ),
    );
  } catch {
    return new Map(targets.map(({ taskId }) => [taskId, { status: "unavailable" }]));
  }
}

/** Restore only the same projection, under the sidecar and attached index locks. */
export function unretirePurgeProjection(
  db: InstanceType<DatabaseSyncCtor>,
  identity: PurgeTaskIdentity,
): boolean {
  const { sessionId, workspacePath, createdAt, projectionUpdatedAt } = identity;
  return (
    db
      .prepare(
        "UPDATE purge_index.tasks SET archived=0 WHERE task_id=? AND workspace_path=? AND deleted=1 AND archived=1 " +
          "AND created_at=? AND updated_at=? AND (SELECT count(*) FROM purge_index.tasks WHERE task_id=?)=1",
      )
      .run(sessionId, workspacePath, createdAt, projectionUpdatedAt, sessionId).changes === 1
  );
}

export async function softDeleteSnapshotRows(
  targets: readonly PurgeTaskSnapshot[],
  workspacePath: string,
  dbPath: string = TASKS_INDEX_PATH,
): Promise<number | null> {
  if (!targets.length) return 0;
  try {
    return await withPurgeIndex(dbPath, true, (db) => {
      const mark = db.prepare(
        "UPDATE tasks SET deleted=1 WHERE task_id=? AND workspace_path=? AND deleted=0 " +
          "AND created_at=? AND updated_at=? " +
          "AND (SELECT count(*) FROM tasks WHERE task_id=?)=1",
      );
      return targets.reduce(
        (count, row) =>
          count +
          Number(
            mark.run(row.taskId, workspacePath, row.createdAt, row.updatedAt, row.taskId).changes,
          ),
        0,
      );
    });
  } catch {
    return null;
  }
}

type PurgeCleanupResult = "removed" | "already_absent" | "identity_changed" | "retired_dirty";

/** Called within the sidecar's claim-fenced transaction on the attached index. */
export function deleteTaskRowsForWorkspace(
  db: InstanceType<DatabaseSyncCtor>,
  identities: readonly PurgeTaskIdentity[],
  workspacePath: string,
  legacyRoot?: string,
): Map<string, PurgeCleanupResult> {
  if (!identities.length) return new Map();
  const read = db.prepare("SELECT count(*) AS count FROM purge_index.tasks WHERE task_id=?");
  const remove = db.prepare(
    "DELETE FROM purge_index.tasks WHERE task_id=? AND workspace_path=? " +
      (legacyRoot ? "AND (task_id<>? OR deleted=1) " : "AND deleted=1 AND archived=1 ") +
      "AND created_at=? AND updated_at=?",
  );
  return new Map(
    identities.map((identity) => {
      const { sessionId, createdAt, projectionUpdatedAt } = identity;
      const count = read.get(sessionId)?.["count"];
      if (count === 0) return [sessionId, "already_absent"];
      if (
        count !== 1 ||
        identity.workspacePath !== workspacePath ||
        !isPurgeIndexTimestamp(createdAt) ||
        !isPurgeIndexTimestamp(projectionUpdatedAt)
      )
        return [sessionId, "identity_changed"];
      const { changes } = remove.run(
        sessionId,
        workspacePath,
        ...(legacyRoot ? [legacyRoot] : []),
        createdAt,
        projectionUpdatedAt,
      );
      return [sessionId, changes === 1 ? "removed" : "identity_changed"];
    }),
  );
}

/**
 * Open a connection to tasks-index.sqlite and run `fn` against it, retrying on
 * SQLITE_BUSY contention from the App's Electron host. Two short backoffs
 * (200ms, 400ms) give the App's transaction time to commit. The connection is
 * always closed in `finally` so a thrown error never leaks a handle.
 *
 * Returns whatever `fn` returns, or `null` when node:sqlite is unavailable.
 * Rethrows non-busy errors (or busy errors that exhausted retries) so the
 * caller can classify and log them consistently.
 */
async function withSqliteRetry<T>(
  fn: (con: InstanceType<DatabaseSyncCtor>) => T,
  dbPath: string = TASKS_INDEX_PATH,
  opts: { readOnly?: boolean } = {},
): Promise<T | null> {
  const Sqlite = await loadSqlite();
  if (!Sqlite) return null; // node:sqlite unavailable (Node < 22)
  for (let attempt = 0; attempt < 3; attempt++) {
    // `con` is declared outside try so the finally can close it even when the
    // constructor itself throws (SQLITE_BUSY can surface at open time).
    let con: InstanceType<DatabaseSyncCtor> | null = null;
    try {
      con = new Sqlite(dbPath, {
        timeout: 5000,
        ...(opts.readOnly ? { readOnly: true } : {}),
      });
      return fn(con);
    } catch (e) {
      // Retry only on transient busy/locked; surface everything else.
      if (attempt >= 2 || !isBusyError(e)) throw e;
    } finally {
      con?.close();
    }
    // Release the connection before waiting so other bridges can make progress.
    await sleep(200 * (attempt + 1)); // 200ms, 400ms
  }
  // Unreachable — the loop either returns or throws — but satisfies TS.
  throw new Error("withSqliteRetry: exhausted retries without resolution");
}

/** The App's id for the host every session this bridge creates lives on. */
const LOCAL_HOST_ID = "local";

/**
 * `handoff_pending` bit the App's own `initializeLegacyTaskIdentity` sets on
 * every row it gives an identity; mirrored so an admitted row is
 * indistinguishable from one the App completed itself.
 */
const IDENTITY_ADMITTED_BIT = 8;

/**
 * `handoff_pending` bit for a title override that has not yet been confirmed by
 * the CLI (`writeRecord` raises it for an overridden title; `applyCliFacts`
 * keeps the title while it is set and clears it once the backend echoes the
 * same title with source `custom`).
 */
const TITLE_OVERRIDE_PENDING_BIT = 2;

/** `handoff_pending` bit the App's `markCliOrphan` raises; `applyCliFacts`
 *  clears it on every summary (the session is spoken for again). */
const CLI_ORPHAN_BIT = 4;

/** `handoff_pending` bit for a deletion the CLI has not confirmed;
 *  `applyCliFacts` clears it once a deleted summary arrives. */
const DELETE_HANDOFF_BIT = 1;

/**
 * `applyCliFacts`'s statement, run after the row exists (freshly written or
 * not — the App runs it on both paths). Each `CASE` yields a mask: `~0` leaves
 * the pending bits alone, a complemented constant clears that one bit.
 */
const APPLY_SESSION_FACTS_SQL =
  "UPDATE tasks SET " +
  "cli_title = CASE WHEN cli_title_source = 'custom' AND ? <> 'custom' THEN cli_title ELSE ? END," +
  "cli_title_source = CASE WHEN cli_title_source = 'custom' AND ? <> 'custom' THEN cli_title_source ELSE ? END," +
  "cli_created_at = ?, cli_updated_at = max(coalesce(cli_updated_at, 0), ?)," +
  "cli_last_outcome = coalesce(?, cli_last_outcome)," +
  "cli_deleted = max(coalesce(cli_deleted, 0), ?)," +
  `title = CASE WHEN (handoff_pending & ${TITLE_OVERRIDE_PENDING_BIT}) <> 0 THEN title` +
  " WHEN cli_title_source = 'custom' AND ? <> 'custom' THEN cli_title ELSE ? END," +
  `title_overridden = CASE WHEN (handoff_pending & ${TITLE_OVERRIDE_PENDING_BIT}) <> 0 THEN title_overridden` +
  " WHEN ? = 'custom' OR cli_title_source = 'custom' THEN 1 ELSE 0 END," +
  "updated_at = ?, created_at = ?, task_status = coalesce(?, task_status)," +
  "deleted = max(deleted, ?)," +
  `handoff_pending = (handoff_pending & ~${CLI_ORPHAN_BIT})` +
  ` & CASE WHEN ? = 1 THEN ~${DELETE_HANDOFF_BIT} ELSE ~0 END` +
  ` & CASE WHEN ? = title AND ? = 'custom' THEN ~${TITLE_OVERRIDE_PENDING_BIT} ELSE ~0 END ` +
  "WHERE workspace_key = ? AND task_id = ?";

/**
 * Whether an error means the index predates the 4.x identity / `cli_*` mirror
 * columns. A pre-4.x App lists by workspace_key alone, so the caller degrades
 * to the base column set instead of failing the sync. SQLite words the two
 * shapes differently (`no such column: x` on SELECT/UPDATE, `table tasks has
 * no column named x` on INSERT), hence both arms.
 */
function isMissingMirrorSchema(e: unknown): boolean {
  return /no such (column|table)|has no column named/i.test(
    e instanceof Error ? e.message : String(e),
  );
}

/** The App's `uniqueRootProject`: the id of the ONE live project whose root is
 * exactly this path. Zero or several claimants leave the row unbound (the App
 * binds the folder itself once the user makes it a project). */
function uniqueRootProject(
  con: InstanceType<DatabaseSyncCtor>,
  workspacePath: string,
): string | null {
  const owners = con
    .prepare(
      "SELECT p.project_id AS project_id FROM projects p JOIN project_roots r USING(project_id) " +
        "WHERE p.host_id = ? AND p.deleted = 0 AND r.root_path = ? LIMIT 2",
    )
    .all(LOCAL_HOST_ID, workspacePath) as Array<{ project_id: string }>;
  return owners.length === 1 ? owners[0].project_id : null;
}

/**
 * The project a session belongs to when its own directory is a SUBDIRECTORY of
 * a registered project root (a VSCode window opened on one repo inside a
 * multi-repo project): the longest live root containing it. NULL when none
 * contains it, or when the directory IS a root.
 */
function enclosingProjectRoot(
  con: InstanceType<DatabaseSyncCtor>,
  dir: string,
): string | null {
  const roots = con
    .prepare(
      "SELECT r.root_path AS root FROM projects p JOIN project_roots r USING(project_id) " +
        "WHERE p.host_id = ? AND p.deleted = 0",
    )
    .all(LOCAL_HOST_ID) as Array<{ root: unknown }>;
  let best: string | null = null;
  for (const row of roots) {
    const root = typeof row.root === "string" ? row.root : "";
    if (!root || root === "/") continue;
    if (dir !== root && !dir.startsWith(root + path.sep)) continue;
    if (!best || root.length > best.length) best = root;
  }
  return best === dir ? null : best;
}

/**
 * Where a session STARTED in `dir` is created on the backend: its project
 * root when `dir` is a subdirectory of a registered project, the directory
 * itself otherwise — the directory riding along as an additional one.
 *
 * The App opens a row by asking the backend for `session/list {workspace:
 * <row workspace_path>}`, and the backend answers only for a session whose
 * `directory` IS that workspace (anything else is
 * `project.session-lineage-invalid`); the App's own sessions always start at
 * the project root, so creating on the root is what lets the App both list
 * AND open an editor-driven one. This is the editor side's one added mapping,
 * and it applies to creation only — a resume keeps the directory the session
 * was persisted with.
 *
 * Returns the workspace to create in, plus the original directory (when it
 * differs) and the root that path is the project for.
 */
export async function placementForSession(dir: string): Promise<{
  workspace: string;
  additionalDirectory?: string;
  root: string;
}> {
  if (!existsSync(TASKS_INDEX_PATH)) return { workspace: dir, root: dir };
  try {
    const root = await withSqliteRetry((con) => enclosingProjectRoot(con, dir));
    return root
      ? { workspace: root, additionalDirectory: dir, root }
      : { workspace: dir, root: dir };
  } catch {
    return { workspace: dir, root: dir };
  }
}

/** One session fact row, in the App's `sessions-index` vocabulary. */
export interface SessionFacts {
  taskId: string;
  /** The workspace the row lives under (the App's `workspace_key`). */
  workspacePath: string;
  /** The session's own directory when it differs from workspacePath. */
  rootPath?: string;
  title: string;
  /** default | first_input | generated | custom */
  titleSource?: string;
  /** completed | interrupted | error */
  lastOutcome?: string;
  createdAt: number;
  lastActivityAt: number;
  parentSessionId?: string;
  provider?: string;
  deleted?: boolean;
}

/** The App's `readPresentation` fallback: a full row's meta fields derived from
 * its columns, parsed meta_json layered first (corrupt bytes contribute
 * nothing — the columns still do). */
function readRowMeta(row: Record<string, unknown>): Record<string, unknown> {
  let parsed: Record<string, unknown> = {};
  try {
    const value = JSON.parse(String(row.meta_json ?? "{}")) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      parsed = value as Record<string, unknown>;
    }
  } catch {
    parsed = {};
  }
  const lastOutcome = typeof row.cli_last_outcome === "string" ? row.cli_last_outcome : undefined;
  const displayTitle =
    Number(row.title_overridden) === 1 ? String(row.title ?? "") : String(row.cli_title ?? "");
  return {
    ...parsed,
    taskId: String(row.task_id),
    title: displayTitle,
    workspacePath: String(row.workspace_path),
    createdAt: Number(row.cli_created_at ?? 0),
    updatedAt: Number(row.cli_updated_at ?? 0),
    mode: String(row.mode ?? "default"),
    ...(typeof row.model === "string" && row.model ? { model: row.model } : {}),
    ...(typeof row.provider === "string" && row.provider ? { provider: row.provider } : {}),
    ...(lastOutcome ? { status: lastOutcome === "error" ? "error" : "completed" } : {}),
    ...(Number(row.title_overridden) === 1 || row.cli_title_source === "custom"
      ? { titleOverridden: true }
      : { titleOverridden: false }),
  };
}

/**
 * `writeRecord`'s column set — the App's insert for one session fact row
 * (identity from `admitTaskIdentity`, cli_* mirror from `applyCliFacts`, both
 * folded in so a single statement leaves a fully listed row).
 */
function insertFactsRow(
  con: InstanceType<DatabaseSyncCtor>,
  facts: SessionFacts,
  metaJson: string,
): void {
  const titleSource = facts.titleSource ?? "default";
  // The App's `ingest` normalizes the stored status (interrupted reads as
  // completed) for the insert; the UPDATE that follows on every path then
  // stores the backend's raw value, as the App's own statement does.
  const taskStatus = facts.lastOutcome
    ? facts.lastOutcome === "error"
      ? "error"
      : "completed"
    : null;
  con
    .prepare(
      "INSERT INTO tasks (" +
        " workspace_key, workspace_path, workspace_identity, task_id, title, task_status," +
        " provider, mode, model, migration_source, forked_from_task_id, cron_automation_id," +
        " off_peak_task_id, created_at, updated_at, unread_at, last_unread_at, pinned," +
        " archived, deleted, title_overridden, searchable_text, meta_json," +
        " host_id, root_path, project_id, handoff_pending, cli_title, cli_title_source," +
        " cli_created_at, cli_updated_at, cli_last_outcome, cli_deleted" +
        ") VALUES (?, ?, NULL, ?, ?, ?, ?, 'default', NULL, NULL, ?, NULL, NULL, ?, ?, NULL, 0, 0," +
        " 0, ?, 0, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      facts.workspacePath,
      facts.workspacePath,
      facts.taskId,
      facts.title,
      taskStatus,
      facts.provider ?? "glm",
      facts.parentSessionId ?? null,
      facts.createdAt,
      facts.lastActivityAt,
      facts.deleted ? 1 : 0,
      metaJson,
      LOCAL_HOST_ID,
      facts.rootPath ?? facts.workspacePath,
      uniqueRootProject(con, facts.workspacePath),
      IDENTITY_ADMITTED_BIT,
      facts.title,
      titleSource,
      facts.createdAt,
      facts.lastActivityAt,
      facts.lastOutcome ?? null,
      facts.deleted ? 1 : 0,
    );
}

/**
 * The pre-4.x column subset: an index without the identity/mirror columns
 * still lists by workspace_key, so the row is written with the base columns
 * and nothing else (see {@link isMissingMirrorSchema}).
 */
function insertLegacyRow(
  con: InstanceType<DatabaseSyncCtor>,
  facts: SessionFacts,
  metaJson: string,
): void {
  con
    .prepare(
      "INSERT OR IGNORE INTO tasks " +
        "(workspace_key, workspace_path, workspace_identity, task_id, title, task_status," +
        " provider, mode, model, created_at, updated_at, unread_at, pinned, archived, deleted," +
        " title_overridden, meta_json, searchable_text) " +
        "VALUES (?, ?, NULL, ?, ?, ?, ?, 'default', NULL, ?, ?, NULL, 0, 0, ?, 0, ?, '')",
    )
    .run(
      facts.workspacePath,
      facts.workspacePath,
      facts.taskId,
      facts.title,
      facts.lastOutcome ?? null,
      facts.provider ?? "glm",
      facts.createdAt,
      facts.lastActivityAt,
      facts.deleted ? 1 : 0,
      metaJson,
    );
}

/** Insert the fact row, degrading to the pre-4.x column set on an old index. */
function insertSessionRow(
  con: InstanceType<DatabaseSyncCtor>,
  facts: SessionFacts,
  metaJson: string,
): void {
  try {
    insertFactsRow(con, facts, metaJson);
  } catch (e) {
    if (!isMissingMirrorSchema(e)) throw e;
    insertLegacyRow(con, facts, metaJson);
  }
}

/**
 * Move a session's existing row to the workspace it is recorded under now.
 * The App keys a row by `(workspace_key, task_id)` but also keeps
 * `(host_id, task_id)` unique: a row first written under another workspace
 * (an older bridge's placement, a session since moved in the backend store)
 * would make the insert collide, and left there it keeps the App opening the
 * session under the wrong path. A pre-identity row (`host_id` NULL) is taken
 * along and given the identity the App's `admitTaskIdentity` would. Group
 * membership is keyed by workspace too, so a moved row leaves its
 * user-organized groups. False when there is no such row.
 */
function relocateRow(
  con: InstanceType<DatabaseSyncCtor>,
  target: { taskId: string; workspacePath: string; rootPath: string },
): boolean {
  const stale = (() => {
    try {
      return con
        .prepare(
          "SELECT workspace_key FROM tasks WHERE task_id = ? AND (host_id = ? OR host_id IS NULL) LIMIT 1",
        )
        .get(target.taskId, LOCAL_HOST_ID) as { workspace_key?: string } | undefined;
    } catch (e) {
      // A pre-4.x index has no identity columns, so its rows cannot be misplaced.
      if (isMissingMirrorSchema(e)) return undefined;
      throw e;
    }
  })();
  const staleKey = stale?.workspace_key;
  if (!staleKey || staleKey === target.workspacePath) return false;
  con
    .prepare(
      "UPDATE tasks SET workspace_key = ?, workspace_path = ?, root_path = ?, project_id = ?," +
        " host_id = ?, handoff_pending = handoff_pending | ?" +
        " WHERE task_id = ? AND workspace_key = ?",
    )
    .run(
      target.workspacePath,
      target.workspacePath,
      target.rootPath,
      uniqueRootProject(con, target.workspacePath),
      LOCAL_HOST_ID,
      IDENTITY_ADMITTED_BIT,
      target.taskId,
      staleKey,
    );
  return true;
}

/** The legacy mirror of `applyCliFacts`'s UPDATE for a pre-4.x index. */
function applyFactsLegacy(
  con: InstanceType<DatabaseSyncCtor>,
  facts: SessionFacts,
  metaJson: string,
): boolean {
  const titleSource = facts.titleSource ?? "default";
  const exists = con
    .prepare("SELECT 1 FROM tasks WHERE workspace_key = ? AND task_id = ?")
    .get(facts.workspacePath, facts.taskId);
  if (!exists) {
    insertLegacyRow(con, facts, metaJson);
    return true;
  }
  const changes = Number(
    con
      .prepare(
        "UPDATE tasks SET title = CASE WHEN title_overridden = 1 THEN title ELSE ? END," +
          " title_overridden = CASE WHEN ? = 'custom' THEN 1 ELSE title_overridden END," +
          " updated_at = ?, task_status = coalesce(?, task_status), deleted = max(deleted, ?)" +
          " WHERE workspace_key = ? AND task_id = ?",
      )
      .run(
        facts.title,
        titleSource,
        facts.lastActivityAt,
        facts.lastOutcome ?? null,
        facts.deleted ? 1 : 0,
        facts.workspacePath,
        facts.taskId,
      ).changes,
  );
  return changes > 0;
}

/**
 * Apply one authoritative session summary — the bridge's `ingest` +
 * `applyCliFacts`. Missing rows are created (with identity + mirror); existing
 * rows get the `cli_*` mirror, the title (user overrides win), the activity
 * timestamps and the outcome, exactly like the App's own statement. `removed`
 * summaries tombstone through {@link applySessionDeleted} instead.
 */
export async function applySessionFacts(facts: SessionFacts): Promise<boolean> {
  if (!existsSync(TASKS_INDEX_PATH)) return false;
  const titleSource = facts.titleSource ?? "default";
  const meta: Record<string, unknown> = {
    taskId: facts.taskId,
    traceId: facts.taskId,
    title: facts.title,
    titleOverridden: false,
    workspacePath: facts.workspacePath,
    createdAt: facts.createdAt,
    updatedAt: facts.lastActivityAt,
    mode: "default",
    provider: facts.provider ?? "glm",
    ...(facts.parentSessionId ? { forkedFromTaskId: facts.parentSessionId } : {}),
    ...(facts.lastOutcome
      ? { status: facts.lastOutcome === "error" ? "error" : "completed" }
      : {}),
  };
  const metaJson = JSON.stringify(meta);
  try {
    const result = await withSqliteRetry((con) => {
      con.exec("BEGIN IMMEDIATE");
      try {
        const target = {
          taskId: facts.taskId,
          workspacePath: facts.workspacePath,
          rootPath: facts.rootPath ?? facts.workspacePath,
        };
        const row = con
          .prepare(
            "SELECT task_id, created_at, cli_created_at FROM tasks WHERE workspace_key = ? AND task_id = ?",
          )
          .get(facts.workspacePath, facts.taskId) as Record<string, unknown> | undefined;
        if (!row || (row.cli_created_at == null && Number(row.created_at) === 0)) {
          // No row, or the App's still-unmaterialized reservation: the fact
          // row replaces it. (The App's own `writeRecord` carries a
          // reservation's rename/pin/archive over; this bridge never drives a
          // session the App reserved but did not send, so there is none.)
          if (row) {
            con
              .prepare("DELETE FROM tasks WHERE workspace_key = ? AND task_id = ?")
              .run(facts.workspacePath, facts.taskId);
          }
          if (!relocateRow(con, target)) insertSessionRow(con, facts, metaJson);
        }
        // The App's own order — the row first, then this UPDATE on it, on a
        // fresh row as much as an existing one: the insert's columns are only
        // where the title, override, outcome and pending bits start.
        con.prepare(APPLY_SESSION_FACTS_SQL).run(
          titleSource,
          facts.title,
          titleSource,
          titleSource,
          facts.createdAt,
          facts.lastActivityAt,
          facts.lastOutcome ?? null,
          facts.deleted ? 1 : 0,
          titleSource,
          facts.title,
          titleSource,
          facts.lastActivityAt,
          facts.createdAt,
          facts.lastOutcome ?? null,
          facts.deleted ? 1 : 0,
          facts.deleted ? 1 : 0,
          facts.title,
          titleSource,
          facts.workspacePath,
          facts.taskId,
        );
        con.exec("COMMIT");
        return true;
      } catch (e) {
        if (con.isTransaction) con.exec("ROLLBACK");
        throw e;
      }
    });
    return result ?? false;
  } catch (e) {
    if (isMissingMirrorSchema(e)) {
      // A pre-4.x index: the same summary through the base columns only.
      try {
        return (await withSqliteRetry((con) => applyFactsLegacy(con, facts, metaJson))) ?? false;
      } catch (e2) {
        warn(`tasks-index fact sync skipped: ${e2 instanceof Error ? e2.message : String(e2)}`);
        return false;
      }
    }
    warn(`tasks-index fact sync skipped: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/** The App's `applyCliDeletion`: a session the backend removed is tombstoned
 * (deleted + cli_deleted), never physically dropped. */
export async function applySessionDeleted(taskId: string): Promise<boolean> {
  if (!existsSync(TASKS_INDEX_PATH)) return false;
  try {
    const result = await withSqliteRetry((con) => {
      try {
        return Number(
          con
            .prepare(
              `UPDATE tasks SET cli_deleted = 1, deleted = 1, handoff_pending = handoff_pending & ~${DELETE_HANDOFF_BIT} ` +
                "WHERE task_id = ?",
            )
            .run(taskId).changes,
        );
      } catch (e) {
        if (!isMissingMirrorSchema(e)) throw e;
        return Number(
          con.prepare("UPDATE tasks SET deleted = 1 WHERE task_id = ?").run(taskId).changes,
        );
      }
    });
    return (result ?? 0) > 0;
  } catch (e) {
    warn(`tasks-index deletion sync skipped: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/** The App's display fields for one session — the snapshot-derived half of a
 * row (`buildPresentationFromSnapshot`). */
export interface SessionPresentation {
  mode?: string;
  model?: string;
  thoughtLevel?: string;
  lastError?: { code?: string; detail?: string; attribution?: string; message?: string };
  target?: unknown;
}

/**
 * The row write half of `updateTaskPresentation`: merge display fields into
 * meta_json, the mode/model columns and (optionally) searchable_text. Runs on
 * the caller's connection/transaction; false when the row is missing.
 */
function writePresentation(
  con: InstanceType<DatabaseSyncCtor>,
  target: { taskId: string; workspacePath: string },
  presentation: SessionPresentation,
  searchableText?: string,
): boolean {
  const row = con
    .prepare("SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?")
    .get(target.workspacePath, target.taskId) as Record<string, unknown> | undefined;
  if (!row) return false;
  const search = searchableText?.trim().slice(0, SEARCHABLE_TEXT_MAX_CHARS);
  const merged: Record<string, unknown> = { ...readRowMeta(row), ...presentation };
  const baseArgs = [
    String(merged.mode ?? "default"),
    typeof merged.model === "string" ? merged.model : null,
    JSON.stringify(merged),
    search ?? null,
  ] as const;
  try {
    con
      .prepare(
        "UPDATE tasks SET mode = ?, model = ?, migration_source = ?, cron_automation_id = ?," +
          " off_peak_task_id = ?, meta_json = ?, searchable_text = coalesce(?, searchable_text)" +
          " WHERE workspace_key = ? AND task_id = ?",
      )
      .run(
        baseArgs[0],
        baseArgs[1],
        typeof merged.migrationSource === "string" ? merged.migrationSource : null,
        typeof merged.cronAutomationId === "string" ? merged.cronAutomationId : null,
        typeof merged.offPeakTaskId === "string" ? merged.offPeakTaskId : null,
        baseArgs[2],
        baseArgs[3],
        target.workspacePath,
        target.taskId,
      );
  } catch (e) {
    // A pre-4.x index has the base columns only (see isMissingMirrorSchema).
    if (!isMissingMirrorSchema(e)) throw e;
    con
      .prepare(
        "UPDATE tasks SET mode = ?, model = ?, meta_json = ?," +
          " searchable_text = coalesce(?, searchable_text)" +
          " WHERE workspace_key = ? AND task_id = ?",
      )
      .run(
        baseArgs[0],
        baseArgs[1],
        baseArgs[2],
        baseArgs[3],
        target.workspacePath,
        target.taskId,
      );
  }
  return true;
}

/**
 * The App's `updateTaskPresentation`: merge display fields into the row's
 * meta_json and its mode/model columns, and refresh `searchable_text` when the
 * caller has a fresh message-text index. Missing rows are left alone (upstream
 * returns null — the facts path owns row creation).
 */
export async function applySessionPresentation(
  target: { taskId: string; workspacePath: string },
  presentation: SessionPresentation,
  searchableText?: string,
): Promise<boolean> {
  if (!existsSync(TASKS_INDEX_PATH)) return false;
  try {
    const result = await withSqliteRetry((con) => {
      con.exec("BEGIN IMMEDIATE");
      try {
        const written = writePresentation(con, target, presentation, searchableText);
        con.exec("COMMIT");
        return written;
      } catch (e) {
        if (con.isTransaction) con.exec("ROLLBACK");
        throw e;
      }
    });
    return result ?? false;
  } catch (e) {
    warn(`tasks-index presentation sync skipped: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/** The App's searchable-text cap (`buildSearchableTextFromSnapshot`). */
export const SEARCHABLE_TEXT_MAX_CHARS = 200_000;

/**
 * Seed or refresh the row of a session this bridge just materialized —
 * created, loaded, resumed or forked — mirroring the App's create path: the
 * display fields come from the materialization read (mode, model selection,
 * thought level) and a missing row is filled with the session's own creation
 * values, so the row lists immediately instead of waiting for its first
 * turn's summary. Later facts and presentations maintain it.
 *
 * Returns true if written, false on failure (logged, never thrown).
 */
export async function recordCreatedSession(session: {
  taskId: string;
  workspacePath: string;
  rootPath?: string;
  title?: string;
  titleSource?: string;
  traceId?: string;
  createdAt: number;
  updatedAt: number;
  mode?: string;
  model?: string;
  thoughtLevel?: string;
}): Promise<boolean> {
  if (!existsSync(TASKS_INDEX_PATH)) return false; // App never installed → no index.
  const metaJson = JSON.stringify({
    taskId: session.taskId,
    traceId: session.traceId ?? session.taskId,
    title: session.title ?? "",
    titleOverridden: false,
    workspacePath: session.workspacePath,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    mode: session.mode,
    provider: "glm",
  });
  const target = { taskId: session.taskId, workspacePath: session.workspacePath };
  const presentation: SessionPresentation = {
    mode: session.mode,
    ...(session.model ? { model: session.model } : {}),
    ...(session.thoughtLevel ? { thoughtLevel: session.thoughtLevel } : {}),
  };
  try {
    const result = await withSqliteRetry((con) => {
      con.exec("BEGIN IMMEDIATE");
      try {
        const existing = con
          .prepare("SELECT 1 FROM tasks WHERE workspace_key = ? AND task_id = ?")
          .get(target.workspacePath, target.taskId);
        if (!existing) {
          if (!relocateRow(con, { ...target, rootPath: session.rootPath ?? session.workspacePath })) {
            insertSessionRow(
              con,
              {
                taskId: session.taskId,
                workspacePath: session.workspacePath,
                rootPath: session.rootPath,
                title: session.title ?? "",
                titleSource: session.titleSource ?? "default",
                createdAt: session.createdAt,
                lastActivityAt: session.updatedAt,
              },
              metaJson,
            );
          }
          // The App writes the display fields from its create snapshot right
          // after the reservation, not as part of the facts — on a row moved
          // here too, which only carried what its older placement knew.
          writePresentation(con, target, presentation);
        }
        con.exec("COMMIT");
        return true;
      } catch (e) {
        if (con.isTransaction) con.exec("ROLLBACK");
        throw e;
      }
    });
    return result ?? false;
  } catch (e) {
    warn(`tasks-index sync skipped: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/**
 * User-driven rename (remote rename endpoint): pins the title with
 * title_overridden=1 — the same marker the App's own rename flow sets — so no
 * later automatic write can touch it. The App's `writeRecord` additionally
 * raises `handoff_pending` bit 2 for an overridden title; that bit is what its
 * `applyCliFacts` honors to KEEP the title until the backend reports the same
 * title with source `custom` (the rename command's own echo) — raised here for
 * the same window. Best-effort: returns false when the row is missing or the
 * index is unavailable.
 */
export async function renameSessionTask(taskId: string, title: string): Promise<boolean> {
  if (!existsSync(TASKS_INDEX_PATH)) return false;
  const trimmed = title.trim().slice(0, 80);
  if (!trimmed) return false;
  try {
    const result = await withSqliteRetry((con) => {
      const row = con
        .prepare("SELECT deleted, meta_json FROM tasks WHERE task_id=?")
        .get(taskId) as { deleted: number; meta_json: string } | undefined;
      // Deleted rows stay tombstoned: a rename racing a delete must not
      // refresh updated_at and keep the row looking alive (upstream
      // applyAgentPatch returns null on deleted rows for the same reason).
      if (!row || row.deleted === 1) return false;
      let metaJson: string;
      try {
        const meta = JSON.parse(row.meta_json ?? "{}") as Record<string, unknown>;
        meta["title"] = trimmed;
        metaJson = JSON.stringify(meta);
      } catch {
        // meta_json corrupt/unparseable — the App will fall back to the title
        // column anyway, so keep the stored bytes rather than guessing.
        metaJson = row.meta_json ?? "{}";
      }
      con
        .prepare(
          "UPDATE tasks SET title=?, title_overridden=1, updated_at=?, meta_json=? WHERE task_id=?",
        )
        .run(trimmed, Date.now(), metaJson, taskId);
      try {
        con
          .prepare(
            "UPDATE tasks SET handoff_pending = handoff_pending | ? WHERE task_id = ?",
          )
          .run(TITLE_OVERRIDE_PENDING_BIT, taskId);
      } catch (e) {
        if (!isMissingMirrorSchema(e)) throw e;
      }
      return true;
    });
    return result ?? false;
  } catch (e) {
    warn(`tasks-index rename skipped: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

// ---------- soft delete (tombstones, upstream deleteTask semantics) ----------

/**
 * Soft-delete one session — the upstream App's own delete semantics
 * ("将已持久化 task 标记为列表不可见；CLI session 内容继续保留"): the tasks
 * row gets deleted=1, every reader (this bridge's listings, the hub's project
 * list, the desktop App sidebar) hides it, and the backend store keeps the
 * conversation intact. Reversible by clearing the flag; there is no
 * physical-delete path.
 *
 * A session with no tasks row yet (pre-sync era, App never reindexed) gets a
 * minimal tombstone row first — INSERT OR IGNORE never touches an existing
 * row's title/overrides; the UPDATE then flips the flag (idempotent).
 */
interface SoftDeleteTaskOptions {
  taskId: string;
  workspacePath: string;
  title?: string;
}

function prepareTaskTombstone(opts: SoftDeleteTaskOptions) {
  const nowMs = Date.now();
  const title = (opts.title ?? "").trim().slice(0, 80) || "deleted session";
  const meta = {
    taskId: opts.taskId,
    traceId: opts.taskId,
    title,
    titleOverridden: false,
    workspacePath: opts.workspacePath,
    createdAt: nowMs,
    updatedAt: nowMs,
    mode: "default",
    provider: "glm",
    status: "completed",
    target: null,
  };
  const metaJson = JSON.stringify(meta);
  return (con: InstanceType<DatabaseSyncCtor>, existing: boolean) => {
    if (!existing) {
      con
        .prepare(
          "INSERT OR IGNORE INTO tasks " +
            "(workspace_key, workspace_path, workspace_identity, task_id, " +
            " title, task_status, provider, mode, model, " +
            " created_at, updated_at, unread_at, pinned, archived, deleted, " +
            " title_overridden, meta_json, searchable_text) " +
            "VALUES (?, ?, NULL, ?, ?, 'completed', 'glm', 'default', NULL, ?, ?, NULL, 0, 0, 1, 0, ?, ?)",
        )
        .run(
          opts.workspacePath,
          opts.workspacePath,
          opts.taskId,
          title,
          nowMs,
          nowMs,
          metaJson,
          title,
        );
    }
    con
      .prepare("UPDATE tasks SET deleted=1, updated_at=? WHERE task_id=? AND deleted=0")
      .run(nowMs, opts.taskId);
  };
}

export async function softDeleteTask(opts: SoftDeleteTaskOptions): Promise<boolean> {
  if (!existsSync(TASKS_INDEX_PATH)) return false;
  try {
    const write = prepareTaskTombstone(opts);
    const result = await withSqliteRetry((con) => {
      // Insert only when this ID is absent, even if an existing row spells
      // its workspace_key differently from this bridge.
      write(con, !!con.prepare("SELECT 1 FROM tasks WHERE task_id=?").get(opts.taskId));
      return true;
    });
    // null = node:sqlite unavailable (withSqliteRetry ran nothing) — the
    // tombstone was NOT written; never report success (503 at the endpoint).
    return result ?? false;
  } catch (e) {
    warn(`tasks-index soft delete skipped: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/** Tombstone exactly one incarnation and capture its identity in the same write. */
export async function capturePurgeTombstone(
  opts: SoftDeleteTaskOptions,
): Promise<PurgeIndexRow | null> {
  try {
    const write = prepareTaskTombstone(opts);
    return await withPurgeIndex(TASKS_INDEX_PATH, true, (db) => {
      const read = db.prepare(
        "SELECT " + PURGE_INDEX_COLUMNS + " FROM tasks WHERE task_id=? LIMIT 2",
      );
      const before = read.all(opts.taskId) as unknown as PurgeIndexRow[];
      if (before.length > 1 || (before[0] && !hasPurgeIdentity(before[0]))) return null;
      write(db, before.length === 1);
      const row = read.get(opts.taskId) as unknown as PurgeIndexRow | undefined;
      return row?.deleted === 1 ? row : null;
    });
  } catch (error) {
    warn("tasks-index purge tombstone skipped: " + String(error));
    return null;
  }
}

/** Raw legacy index facts. Nullable timestamps are evidence for attribution, not for cleanup. */
function legacyMetaDigest(value: unknown): string | null {
  if (typeof value === "string") return "text:" + createHash("sha256").update(value).digest("hex");
  if (value instanceof Uint8Array)
    return "blob:" + createHash("sha256").update(value).digest("hex");
  if (value === null) return null;
  return typeof value + ":" + String(value);
}

export function readLegacyPurgeRows(
  db: InstanceType<DatabaseSyncCtor>,
  table: "tasks" | "purge_index.tasks",
  taskId: string,
): Record<string, unknown>[] {
  return db
    .prepare(
      "SELECT workspace_key, workspace_path, workspace_identity, created_at, updated_at, deleted, archived, meta_json " +
        "FROM " +
        table +
        " WHERE task_id=? ORDER BY workspace_key",
    )
    .all(taskId)
    .map(({ meta_json, ...row }) => ({
      ...row,
      meta_digest: legacyMetaDigest(meta_json),
    }));
}

export async function captureDirtyPurgeTombstone(
  taskId: string,
  workspaceKey: (path: string) => string,
): Promise<{
  taskId: string;
  workspacePath: string;
  dirtyRows: ReturnType<typeof readLegacyPurgeRows>;
} | null> {
  try {
    return await withPurgeIndex(TASKS_INDEX_PATH, true, (db) => {
      const rows = readLegacyPurgeRows(db, "tasks", taskId);
      const workspacePath = rows[0]?.["workspace_path"];
      if (
        typeof workspacePath !== "string" ||
        !workspacePath ||
        (rows.length === 1 &&
          typeof rows[0]?.["created_at"] === "number" &&
          typeof rows[0]?.["updated_at"] === "number" &&
          isPurgeIndexTimestamp(rows[0]["created_at"]) &&
          isPurgeIndexTimestamp(rows[0]["updated_at"]))
      ) {
        return null;
      }
      const key = workspaceKey(workspacePath);
      if (
        rows.some(
          (row) =>
            typeof row["workspace_path"] !== "string" ||
            !row["workspace_path"] ||
            workspaceKey(row["workspace_path"]) !== key,
        )
      )
        return null;
      db.prepare("UPDATE tasks SET deleted=1 WHERE task_id=? AND deleted=0").run(taskId);
      return { taskId, workspacePath, dirtyRows: readLegacyPurgeRows(db, "tasks", taskId) };
    });
  } catch {
    return null;
  }
}

/** Verify the tombstone under the write lock before clearing its archive flag. */
export async function clearPurgeTombstoneArchive(
  root: PurgeTaskSnapshot & { workspacePath: string },
  clear: () => boolean,
): Promise<boolean> {
  try {
    return await withPurgeIndex(TASKS_INDEX_PATH, true, (db) => {
      const rows = db
        .prepare("SELECT " + PURGE_INDEX_COLUMNS + " FROM tasks WHERE task_id=? LIMIT 2")
        .all(root.taskId) as unknown as PurgeIndexRow[];
      const row = taskWorkspaceCheck(rows, root.workspacePath);
      return row.status === "ok" &&
        row.deleted === 1 &&
        row.createdAt === root.createdAt &&
        row.updatedAt === root.updatedAt
        ? clear()
        : true;
    });
  } catch {
    return false;
  }
}

/**
 * Soft-delete EVERY task row of a workspace — "delete the project" is just
 * "delete its sessions" en masse: the hub's project list derives from
 * deleted=0 rows, so the project disappears until a new session runs there
 * again (a hide, not a ban). Idempotent; returns the number of rows flipped.
 */
export async function softDeleteWorkspaceTasks(
  workspacePath: string,
  dbPath: string = TASKS_INDEX_PATH,
): Promise<number> {
  if (!existsSync(dbPath)) return 0;
  try {
    const flipped = await withSqliteRetry(
      (con) =>
        Number(
          con
            .prepare(
              "UPDATE tasks SET deleted=1, updated_at=? WHERE workspace_path=? AND deleted=0",
            )
            .run(Date.now(), workspacePath).changes,
        ),
      dbPath,
    );
    return flipped ?? 0;
  } catch (e) {
    warn(`tasks-index workspace delete failed: ${e instanceof Error ? e.message : String(e)}`);
    return 0;
  }
}

/**
 * One tasks row the maintenance sweep may want to inspect: its identity and
 * the workspace attribution the backend's deletion preview needs.
 */
export interface MaintenanceTaskRow {
  taskId: string;
  workspacePath: string;
  title: string;
  archived: boolean;
}

/**
 * A row younger than this is never a sweep candidate. A session the store
 * has not persisted yet (created, first input not sent — the CLI writes the
 * session row at first input) previews as `not-found` exactly like a lost
 * one, while its index row is what keeps the project listed: an `includeLive`
 * sweep run while such a draft is open must not take the row away.
 */
const FRESH_TASK_ROW_MS = 24 * 60 * 60 * 1000;

/**
 * Candidate rows for the orphan-index sweep (see
 * `src/remote/orphan-archive-endpoint.ts` for what makes a row an orphan).
 *
 * Default scope is the ARCHIVED rows that are not soft-deleted: those are
 * exactly the rows the App's archive management offers for permanent
 * deletion, and the ones that can get stuck at `not-found` forever. With
 * `includeLive` the VISIBLE rows join the candidates too — useful once the
 * sweep has proven itself, and it is opt-in because a live row can still
 * hold a real conversation (the sweep keeps every `alive` verdict anyway).
 * Rows younger than a day stay out of both (see `FRESH_TASK_ROW_MS`).
 *
 * Read-only; any failure yields an empty list rather than an error, so a
 * broken index cannot masquerade as "nothing to clean" AND cannot fail the
 * request either — the caller reports the count it got back.
 */
export async function maintenanceTaskRows(
  opts: { includeLive?: boolean } = {},
  dbPath: string = TASKS_INDEX_PATH,
): Promise<MaintenanceTaskRow[]> {
  if (!existsSync(dbPath)) return [];
  try {
    const rows = await withSqliteRetry(
      (con) =>
        con
          .prepare(
            "SELECT task_id AS id, workspace_path AS ws, title AS t, archived AS a " +
              "FROM tasks WHERE deleted=0 AND coalesce(created_at,0) <= ?" +
              " AND (archived=1" +
              (opts.includeLive ? " OR archived=0" : "") +
              ")",
          )
          .all(Date.now() - FRESH_TASK_ROW_MS) as Array<{
          id: unknown;
          ws: unknown;
          t: unknown;
          a: unknown;
        }>,
      dbPath,
    );
    const out: MaintenanceTaskRow[] = [];
    for (const r of rows ?? []) {
      if (typeof r.id !== "string" || !r.id) continue;
      if (typeof r.ws !== "string" || !r.ws) continue;
      out.push({
        taskId: r.id,
        workspacePath: r.ws,
        title: typeof r.t === "string" ? r.t : "",
        archived: r.a === 1,
      });
    }
    return out;
  } catch (e) {
    warn(`tasks-index maintenance scan skipped: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
}

function retireTasksOn(con: InstanceType<DatabaseSyncCtor>, ids: readonly string[]): number {
  if (!ids.length) return 0;
  return Number(
    con
      .prepare(
        "UPDATE tasks SET archived=1, updated_at=? " +
          `WHERE task_id IN (${ids.map(() => "?").join(",")}) AND deleted=1`,
      )
      .run(Date.now(), ...ids).changes,
  );
}

/**
 * RETIRE tombstones for sessions the backend can no longer serve
 * (physically deleted upstream via the 3.18+ v4 face, or soft-deleted —
 * upstream resume refuses both with "Session not found", so a revival could
 * only ever resurrect a zombie row whose every use fails with sessionEvicted).
 *
 * Retired = `archived=1` layered on the existing `deleted=1` (issue #376:
 * reuse of the archive filter): every listing already hides `deleted=1 OR
 * archived=1`, revival skips `archived=1` rows, and the hub's resume guard
 * still sees `deleted=1`. Only tombstoned rows are touched — a live row must
 * never gain our retirement marker. Best-effort, never throws.
 */
export async function retireTasks(
  taskIds: string[],
  dbPath: string = TASKS_INDEX_PATH,
): Promise<number> {
  const ids = [...new Set(taskIds)].filter((id) => typeof id === "string" && id);
  if (!ids.length || !existsSync(dbPath)) return 0;
  try {
    const flipped = await withSqliteRetry((con) => retireTasksOn(con, ids), dbPath);
    return flipped ?? 0;
  } catch (e) {
    warn(`tasks-index tombstone retirement skipped: ${e instanceof Error ? e.message : String(e)}`);
    return 0;
  }
}

/** Probe cap for the workspace-branch pre-pass below (matches sqlite's
 * classic 999 host-parameter ceiling with room to spare). */
const RETIRE_PROBE_MAX_IDS = 500;

/**
 * One tasks row's recorded workspace path — the remote hard-delete flow's
 * first-choice `workspace.workspacePath` for the upstream v4 deletion face
 * (the store must answer with the SAME path or the preview refuses with
 * `session-data.identity-mismatch`). Null when the row or index is absent.
 */
export async function taskWorkspacePath(
  taskId: string,
  dbPath: string = TASKS_INDEX_PATH,
): Promise<string | null> {
  if (!existsSync(dbPath)) return null;
  try {
    const row = await withSqliteRetry(
      (con) =>
        con.prepare("SELECT workspace_path AS p FROM tasks WHERE task_id=?").get(taskId) as
          { p: unknown } | undefined,
      dbPath,
    );
    return typeof row?.p === "string" && row.p ? row.p : null;
  } catch {
    return null;
  }
}

/**
 * Every task id recorded for a workspace (deleted or not) — the id list the
 * hub's project hard-delete loops through the per-session v4 deletion face.
 * Uncapped on purpose: the CALLER bounds one purge request and must report
 * the overflow as skipped (a silent truncation here would read as "bytes
 * destroyed" for ids nobody purged).
 */
export async function workspaceTaskIds(
  workspacePath: string,
  dbPath: string = TASKS_INDEX_PATH,
): Promise<string[]> {
  if (!existsSync(dbPath)) return [];
  try {
    const rows = await withSqliteRetry(
      (con) =>
        con
          .prepare("SELECT task_id AS id FROM tasks WHERE workspace_path=?")
          .all(workspacePath) as Array<{ id: unknown }>,
      dbPath,
    );
    const ids: string[] = [];
    for (const r of rows ?? []) if (typeof r.id === "string" && r.id) ids.push(r.id);
    return ids;
  } catch {
    return [];
  }
}

/**
 * Physically remove tasks rows — ONLY for sessions the upstream v4 deletion
 * face has already destroyed (the hard-delete success path) or reports as
 * holding no data (`not-found` / `completed`, the orphan sweep). The row
 * would otherwise be a zombie every future reader has to filter around.
 * Not a general-purpose delete: tombstones (hide) go through softDelete*.
 */
export async function deleteTaskRows(
  taskIds: string[],
  dbPath: string = TASKS_INDEX_PATH,
): Promise<number> {
  const ids = [...new Set(taskIds)].filter((id) => typeof id === "string" && id);
  if (!ids.length || !existsSync(dbPath)) return 0;
  try {
    const removed = await withSqliteRetry(
      (con) =>
        Number(
          con
            .prepare(`DELETE FROM tasks WHERE task_id IN (${ids.map(() => "?").join(",")})`)
            .run(...ids).changes,
        ),
      dbPath,
    );
    return removed ?? 0;
  } catch (e) {
    warn(`tasks-index row removal skipped: ${e instanceof Error ? e.message : String(e)}`);
    return 0;
  }
}

/**
 * Inspect whether a workspace is completely invisible (no `deleted=0 AND
 * archived=0` row) AND still has revivable `deleted=1 AND archived=0`
 * tombstones. Returns `null` when no workspace revival is needed (the common
 * path — either ≥1 visible row exists, or there are no revivable tombstones),
 * else the bounded probe candidate list.
 */
function revivableWorkspaceCandidatesOn(
  con: InstanceType<DatabaseSyncCtor>,
  workspacePath: string,
): { candidates: string[] } | null {
  const visible = con
    .prepare("SELECT 1 FROM tasks WHERE workspace_path=? AND deleted=0 AND archived=0 LIMIT 1")
    .get(workspacePath);
  if (visible !== undefined) return null;
  const rows = con
    .prepare("SELECT task_id AS id FROM tasks WHERE workspace_path=? AND deleted=1 AND archived=0")
    .all(workspacePath) as Array<{ id: unknown }>;
  if (rows.length === 0) return null;
  const candidates: string[] = [];
  for (const r of rows) if (typeof r.id === "string" && r.id) candidates.push(r.id);
  return { candidates: candidates.slice(0, RETIRE_PROBE_MAX_IDS) };
}

function readHiddenIdsOn(con: InstanceType<DatabaseSyncCtor>): Set<string> {
  const rows = con
    .prepare("SELECT task_id AS id FROM tasks WHERE deleted=1 OR archived=1")
    .all() as Array<{ id: unknown }>;
  const out = new Set<string>();
  for (const r of rows) {
    if (typeof r.id === "string") out.add(r.id);
  }
  return out;
}

function readOverriddenTitlesOn(con: InstanceType<DatabaseSyncCtor>): Map<string, string> {
  const rows = con
    .prepare("SELECT task_id AS id, title AS t FROM tasks WHERE title_overridden=1 AND deleted=0")
    .all() as Array<{ id: unknown; t: unknown }>;
  const out = new Map<string, string>();
  for (const r of rows) {
    if (typeof r.id === "string" && typeof r.t === "string" && r.t) out.set(r.id, r.t);
  }
  return out;
}

/**
 * Tasks-index overlays needed by `listSessions`: hidden tombstone ids and
 * durably user-overridden titles.
 */
export interface ListingTaskIndexState {
  hidden: Set<string>;
  overriddenTitles: Map<string, string>;
}

function emptyListingTaskIndexState(): ListingTaskIndexState {
  return { hidden: new Set(), overriddenTitles: new Map() };
}

/**
 * Read hidden ids and overridden titles on a single open SQLite connection,
 * keeping independent non-busy error degradation. Busy errors reach the shared
 * retry; on exhaustion the caller reads each overlay independently.
 */
function readListingOverlayOn(con: InstanceType<DatabaseSyncCtor>): ListingTaskIndexState {
  let hidden = new Set<string>();
  try {
    hidden = readHiddenIdsOn(con);
  } catch (e) {
    if (isBusyError(e)) throw e;
  }
  let overriddenTitles = new Map<string, string>();
  try {
    overriddenTitles = readOverriddenTitlesOn(con);
  } catch (e) {
    if (isBusyError(e)) throw e;
  }
  return { hidden, overriddenTitles };
}

/**
 * Clear delete tombstones when their sessions become USED again (ADR-0031's
 * amendment: a delete is a list-hide, and touching the project/session again
 * cancels it — "undelete = a flag flip", now automatic).
 *
 * Workspace scope: when EVERY row of the workspace is list-hidden (no
 * deleted=0 AND archived=0 row — the state a project delete leaves), any
 * session activity in it revives ALL its deleted rows at once: reopening a
 * project with the CLI/editor and touching any conversation (or creating a
 * new one) brings the whole project back. Runs BEFORE the task-scope flip —
 * reviving the one used session first would make the workspace visible again
 * and suppress the project-wide revival.
 *
 * Task scope: a single tombstoned session that is used again (load with
 * history, resume, a prompt turn) revives itself — the same self-heal
 * doctrine as discovery retirement (ADR-0006). Individually deleted sessions
 * of a VISIBLE workspace stay deleted: the workspace branch runs only at full
 * invisibility, and this branch touches exactly one task id.
 *
 * Archived rows are never revived — `archived=1` is the desktop App's own
 * archive marker (un-deleting would not even unhide them), and since #376 it
 * is also the RETIRED marker (a tombstone whose bytes are gone): flipping
 * `deleted` alone would leave a deleted=0+archived=1 row that masquerades as
 * a user archive.
 *
 * `probeGone` (optional): before the workspace-wide mass revival, the caller
 * can ask the backend which candidate ids it can no longer resume; those
 * RETIRE instead of reviving (see `retireTasks`). A probe that throws or
 * reports nothing leaves the blind revival in place — a probe hiccup must
 * never un-revive a session the store still has.
 *
 * Returns the number of rows revived (0 when there is nothing to revive, no
 * index, or the write fails — best-effort, never throws).
 */
export async function reviveTombstonesOnActivity(
  opts: {
    taskId?: string;
    workspacePath?: string;
    probeGone?: (ids: string[]) => Promise<Set<string>>;
  },
  dbPath: string = TASKS_INDEX_PATH,
): Promise<number> {
  if (!existsSync(dbPath)) return 0;
  try {
    const wsPath = opts.workspacePath;
    if (wsPath && opts.probeGone) {
      // Pre-pass (read-only): only when a mass revival is actually imminent
      // (the workspace is fully invisible and has revivable tombstones) do the
      // candidates matter, so the common visible-workspace path never takes a
      // write connection or re-opens the database.
      const prePass = await withSqliteRetry(
        (con) => ({ pending: revivableWorkspaceCandidatesOn(con, wsPath) }),
        dbPath,
        { readOnly: true },
      );
      if (!prePass) return 0;
      if (!prePass.pending) {
        if (!opts.taskId) return 0;
      } else if (prePass.pending.candidates.length > 0) {
        let gone = new Set<string>();
        try {
          gone = await opts.probeGone(prePass.pending.candidates);
        } catch {
          gone = new Set(); // no verdict — revive blindly (pre-#376 behavior)
        }
        if (gone.size) await retireTasks([...gone], dbPath);
      }
      if (!existsSync(dbPath)) return 0;
    }
    const revived = await withSqliteRetry((con) => {
      let flipped = 0;
      const now = Date.now();
      if (opts.workspacePath) {
        const visible = con
          .prepare(
            "SELECT 1 FROM tasks WHERE workspace_path=? AND deleted=0 AND archived=0 LIMIT 1",
          )
          .get(opts.workspacePath);
        if (visible === undefined) {
          flipped += Number(
            con
              .prepare(
                "UPDATE tasks SET deleted=0, updated_at=? " +
                  "WHERE workspace_path=? AND deleted=1 AND archived=0",
              )
              .run(now, opts.workspacePath).changes,
          );
        }
      }
      if (opts.taskId) {
        flipped += Number(
          con
            .prepare(
              "UPDATE tasks SET deleted=0, updated_at=? WHERE task_id=? AND deleted=1 AND archived=0",
            )
            .run(now, opts.taskId).changes,
        );
      }
      return flipped;
    }, dbPath);
    return revived ?? 0;
  } catch (e) {
    warn(`tasks-index tombstone revival skipped: ${e instanceof Error ? e.message : String(e)}`);
    return 0;
  }
}

/**
 * Consolidated tasks-index read for `listSessions`: checks whether a fully
 * hidden workspace needs tombstone revival, and returns the list-hidden ids
 * (`deleted=1 OR archived=1`) plus user-overridden titles
 * (`title_overridden=1 AND deleted=0`).
 *
 * Common path (no workspace revival needed — no workspace supplied, ≥1 visible
 * row exists, or zero revivable `deleted=1 AND archived=0` tombstones): opens
 * `tasks-index.sqlite` ONCE in read-only mode (no write lock) and closes the
 * handle before returning.
 *
 * Revival path (only when `workspacePath` is supplied, completely invisible,
 * and has ≥1 revivable tombstone): closes the read-only handle BEFORE awaiting
 * `probeGone`, then opens a single write connection to retire any gone ids,
 * re-verify invisibility, revive surviving tombstones, and read the resulting
 * overlays before closing. Best-effort: never throws.
 */
export async function readListingTaskIndex(
  opts: {
    workspacePath?: string;
    probeGone?: (ids: string[]) => Promise<Set<string>>;
  } = {},
  dbPath: string = TASKS_INDEX_PATH,
): Promise<ListingTaskIndexState> {
  if (!existsSync(dbPath)) return emptyListingTaskIndexState();
  const wsPath = opts.workspacePath;
  let firstPass:
    | { needsRevival: true; candidates: string[] }
    | { needsRevival: false; state: ListingTaskIndexState }
    | null;
  try {
    firstPass = await withSqliteRetry(
      (con) => {
        if (wsPath) {
          try {
            const pending = revivableWorkspaceCandidatesOn(con, wsPath);
            if (pending) return { needsRevival: true as const, candidates: pending.candidates };
          } catch (e) {
            if (isBusyError(e)) throw e;
            warn(
              `tasks-index tombstone revival skipped: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
        }
        return { needsRevival: false as const, state: readListingOverlayOn(con) };
      },
      dbPath,
      { readOnly: true },
    );
  } catch (e) {
    if (wsPath) {
      warn(`tasks-index tombstone revival skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
    // After shared retries are exhausted, degrade each overlay independently.
    return {
      hidden: await hiddenTaskIds(dbPath),
      overriddenTitles: await overriddenTaskTitles(dbPath),
    };
  }
  if (!firstPass) return emptyListingTaskIndexState();
  if (!firstPass.needsRevival) return firstPass.state;

  // Read-only handle is already closed; run async backend probe outside SQLite.
  let gone = new Set<string>();
  if (opts.probeGone && firstPass.candidates.length > 0) {
    try {
      gone = await opts.probeGone(firstPass.candidates);
    } catch {
      gone = new Set(); // no verdict — revive blindly (pre-#376 behavior)
    }
  }
  if (!existsSync(dbPath)) return emptyListingTaskIndexState();

  const goneIds = [...new Set(gone)].filter((id) => typeof id === "string" && id);
  try {
    const state = await withSqliteRetry((con) => {
      if (goneIds.length > 0) {
        try {
          retireTasksOn(con, goneIds);
        } catch (e) {
          if (isBusyError(e)) throw e;
          warn(
            `tasks-index tombstone retirement skipped: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
      try {
        const stillVisible = con
          .prepare(
            "SELECT 1 FROM tasks WHERE workspace_path=? AND deleted=0 AND archived=0 LIMIT 1",
          )
          .get(wsPath!);
        if (stillVisible === undefined) {
          con
            .prepare(
              "UPDATE tasks SET deleted=0, updated_at=? " +
                "WHERE workspace_path=? AND deleted=1 AND archived=0",
            )
            .run(Date.now(), wsPath!);
        }
      } catch (e) {
        if (isBusyError(e)) throw e;
        warn(
          `tasks-index tombstone revival skipped: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      return readListingOverlayOn(con);
    }, dbPath);
    return state ?? emptyListingTaskIndexState();
  } catch (e) {
    warn(`tasks-index tombstone revival skipped: ${e instanceof Error ? e.message : String(e)}`);
    // Revival write could not open/commit (e.g. read-only permissions or lock
    // exhaustion): still serve the best-effort read-only overlays, matching the
    // independent hiddenTaskIds / overriddenTaskTitles degradation.
    try {
      const fallback = await withSqliteRetry(readListingOverlayOn, dbPath, { readOnly: true });
      return fallback ?? emptyListingTaskIndexState();
    } catch {
      return {
        hidden: await hiddenTaskIds(dbPath),
        overriddenTitles: await overriddenTaskTitles(dbPath),
      };
    }
  }
}

/**
 * Task-ids whose tasks rows are list-hidden (deleted or archived tombstones).
 * The sessions listing consults this BEFORE sorting/pagination so pages stay
 * dense and cursors keep naming the exact next row. Silent best-effort: any
 * failure (no index, sqlite unavailable) means "nothing hidden" — listings
 * degrade to showing everything rather than erroring.
 */
export async function hiddenTaskIds(dbPath: string = TASKS_INDEX_PATH): Promise<Set<string>> {
  if (!existsSync(dbPath)) return new Set();
  try {
    const out = await withSqliteRetry(readHiddenIdsOn, dbPath, { readOnly: true });
    return out ?? new Set();
  } catch {
    return new Set();
  }
}

/**
 * Whether a session's tasks row carries the deleted tombstone — guards the
 * hub's resume path so a stale client cannot resurrect a deleted thread.
 * False when the row or index is absent (unknown ≠ deleted).
 */
export async function isTaskDeleted(
  taskId: string,
  dbPath: string = TASKS_INDEX_PATH,
): Promise<boolean> {
  if (!existsSync(dbPath)) return false;
  try {
    const row = await withSqliteRetry(
      (con) =>
        con.prepare("SELECT deleted FROM tasks WHERE task_id=?").get(taskId) as
          { deleted: number } | undefined,
      dbPath,
    );
    return row?.deleted === 1;
  } catch {
    return false;
  }
}

// ---------- known workspaces (remote session-create, ADR-0014) ----------

/**
 * Whether the tasks-index row marks this conversation's title as manually
 * renamed (`title_overridden=1`, set by renameSessionTask). Read-only consult
 * for the title listener: the bridge's in-memory rename pin is lost on
 * restart, but the durable flag keeps a later backend `generated` title push
 * from overriding the user's rename. False when the index or row is absent.
 */
export async function isTitleOverridden(taskId: string): Promise<boolean> {
  return (await readTaskTitle(taskId))?.overridden === true;
}

/**
 * One tasks row's title state, for the load/resume title adoption
 * (`adoptStoredTitle`): `overridden: true` means the user renamed this
 * conversation and the durable title must win over the backend's stored
 * (possibly stale) auto title. Null when the row or index is absent.
 */
export async function readTaskTitle(
  taskId: string,
): Promise<{ title: string | null; overridden: boolean } | null> {
  if (!existsSync(TASKS_INDEX_PATH)) return null;
  try {
    const row = await withSqliteRetry(
      (con) =>
        con
          .prepare("SELECT deleted, title, title_overridden FROM tasks WHERE task_id=?")
          .get(taskId) as
          { deleted: number; title: string | null; title_overridden: number } | undefined,
    );
    if (!row || row.deleted === 1) return null;
    return { title: row.title ?? null, overridden: row.title_overridden === 1 };
  } catch {
    return null;
  }
}

/**
 * Every durably user-renamed title (task_id → title, `title_overridden=1`,
 * visible rows). Session listings overlay these onto the backend's rows: the
 * backend store can lag a rename (the v4 renameSession command may still be
 * cold-resuming the session), and the pin is the user's truth. Empty map on
 * any failure — no overlay, backend titles as-is.
 */
export async function overriddenTaskTitles(
  dbPath: string = TASKS_INDEX_PATH,
): Promise<Map<string, string>> {
  if (!existsSync(dbPath)) return new Map();
  try {
    const out = await withSqliteRetry(readOverriddenTitlesOn, dbPath, { readOnly: true });
    return out ?? new Map();
  } catch {
    // Best-effort overlay — an unreadable index must not fail the listing.
    return new Map();
  }
}

/** One known project workspace, as recorded by the App's tasks index. */
export interface KnownWorkspace {
  workspacePath: string;
  sessions: number;
  lastActive: number;
}

/**
 * Whether a recorded workspace path may be offered for remote session
 * creation. Excludes: degenerate roots, system temp trees (macOS /tmp is a
 * symlink to /private/tmp — both spellings; $TMPDIR lives under /var/folders),
 * and the ZCode data root itself (the config home, not a project). The
 * directory must still exist — a moved/deleted project disappears from the
 * list.
 */
export function isSelectableWorkspace(p: string): boolean {
  if (!p || p === "/") return false;
  const excluded = ["/tmp", "/private/tmp", "/var/folders", tmpdir(), zcodeHomeDir()];
  for (const ex of excluded) {
    if (p === ex || p.startsWith(ex + path.sep)) return false;
  }
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Every project workspace the tasks index has ever recorded a VISIBLE session
 * for — the machine's known-projects list. Serves the hub's remote
 * session-create API: the list gates which projects POST /api/instances
 * accepts. A convenience bound, not a security boundary — bridge-side session
 * materialization writes rows too, and a token holder can drive an
 * editor-bridge session in any cwd (the real boundary is the token).
 *
 * Rows the session listing hides (deleted OR archived tombstones) do not make
 * a workspace known: a project whose every row is archived renders as an
 * empty entry in the remote project list (nothing to resume), so it stays off
 * the list until a new unarchived session records it again — same hide-≠-ban
 * semantics as the delete tombstones.
 *
 * Read-only and best-effort: node:sqlite unavailable → empty list; lock
 * contention retries via withSqliteRetry; other failures warn and return
 * empty. `dbPath` defaults to the App's index (tests inject a fixture).
 */
export async function listKnownWorkspaces(
  dbPath: string = TASKS_INDEX_PATH,
): Promise<KnownWorkspace[]> {
  if (!existsSync(dbPath)) return [];
  try {
    const rows = await withSqliteRetry(
      (con) =>
        con
          .prepare(
            "SELECT workspace_path AS p, COUNT(*) AS n, MAX(updated_at) AS t " +
              "FROM tasks WHERE deleted=0 AND archived=0 GROUP BY workspace_key ORDER BY t DESC",
          )
          .all() as Array<{ p: unknown; n: unknown; t: unknown }>,
      dbPath,
    );
    if (!rows) return []; // node:sqlite unavailable (Node < 22)
    const out: KnownWorkspace[] = [];
    for (const r of rows) {
      const p = typeof r.p === "string" ? r.p : "";
      if (!isSelectableWorkspace(p)) continue;
      out.push({
        workspacePath: p,
        sessions: typeof r.n === "number" ? r.n : 0,
        lastActive: typeof r.t === "number" ? r.t : 0,
      });
    }
    return out;
  } catch (e) {
    warn(`tasks-index workspace list failed: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
}
