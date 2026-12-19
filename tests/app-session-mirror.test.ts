/**
 * End-to-end tests for the App mirror (src/app-session-mirror.ts): the same
 * `sessions-index` frames the desktop host consumes drive the bridge's
 * tasks-index rows, and a `session/read` fills the presentation fields.
 *
 * These run the production statements against the real `node:sqlite` on the
 * App's 4.2.0 schema — the behavior under test IS the SQL and the frame
 * mapping, so a fake store would only assert itself. The backend is scripted:
 * what matters is that the frames ARRIVE through the same v4 frame path the
 * bridge's reader feeds (`ingestV4Frame`), not that a real backend exists.
 */

import { mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ingestV4Frame } from "../src/v2/queue.js";
import {
  noteCreatedSession,
  refreshSessionPresentation,
  resetAppSessionMirror,
  startAppSessionMirror,
  stopAppSessionMirror,
  type MaterializationSnapshot,
} from "../src/app-session-mirror.js";
import type { ZcodeBackend } from "../src/backend/client.js";
import type { ZcodeAcpServer } from "../src/server.js";
import { ZCODE_CREDS_PATH } from "../src/utils.js";

// vite would try to resolve a static `node:sqlite` import as a file — answer
// the module id with the REAL module (same escape the other index tests use).
const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");
vi.mock("node:sqlite", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
});

const DB_PATH = path.join(path.dirname(ZCODE_CREDS_PATH), "tasks-index.sqlite");
const PROJECT_ROOT = "/ws/bolo";
const SESSION_DIR = "/ws/bolo/magic-tv";
const PROJECT_ID = "proj-1";
const T0 = 1_797_000_000_000;
const MINUTE_MS = 60_000;

const TASKS_DDL = `
CREATE TABLE hosts (
 host_id TEXT PRIMARY KEY, kind TEXT NOT NULL, target_json TEXT, membership_id TEXT,
 position INTEGER NOT NULL DEFAULT 0, last_connection_status TEXT, last_connection_error TEXT, last_opened_at INTEGER);
CREATE TABLE projects (
 project_id TEXT PRIMARY KEY, host_id TEXT NOT NULL REFERENCES hosts(host_id), name TEXT NOT NULL,
 name_overridden INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
 pinned_at INTEGER, deleted INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE project_roots (
 project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
 root_path TEXT NOT NULL, position INTEGER NOT NULL, is_primary INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(project_id,root_path));
CREATE TABLE tasks (
 workspace_key TEXT NOT NULL, workspace_path TEXT NOT NULL, workspace_identity TEXT,
 task_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', task_status TEXT, provider TEXT,
 mode TEXT NOT NULL DEFAULT 'build', model TEXT, migration_source TEXT,
 forked_from_task_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
 unread_at INTEGER, pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
 deleted INTEGER NOT NULL DEFAULT 0, title_overridden INTEGER NOT NULL DEFAULT 0,
 meta_json TEXT NOT NULL DEFAULT '{}', searchable_text TEXT NOT NULL DEFAULT '',
 cron_automation_id TEXT, last_unread_at INTEGER NOT NULL DEFAULT 0, off_peak_task_id TEXT,
 host_id TEXT, root_path TEXT, project_id TEXT, execution_directories TEXT,
 sort_order INTEGER, cli_title TEXT, handoff_pending INTEGER NOT NULL DEFAULT 0,
 cli_title_source TEXT, cli_created_at INTEGER, cli_updated_at INTEGER,
 cli_last_outcome TEXT, cli_deleted INTEGER, worktree_root TEXT, unarchived_at INTEGER,
 PRIMARY KEY (workspace_key, task_id));
CREATE UNIQUE INDEX idx_tasks_host_task ON tasks (host_id, task_id);
`;

let db: InstanceType<typeof DatabaseSync>;

/** A server whose only populated surface is what the mirror touches. */
function fakeServer(
  backend: ZcodeBackend,
  overrides: { read?: () => MaterializationSnapshot } = {},
) {
  const reads: string[] = [];
  const subscribes: string[] = [];
  const scripted = backend as unknown as {
    request: (id: number, method: string, params?: Record<string, unknown>) => Promise<unknown>;
  };
  const inner = scripted.request;
  scripted.request = async (id, method, params = {}) => {
    if (method === "session/read") {
      reads.push(String(params.sessionId));
      return { result: overrides.read?.() ?? {} };
    }
    if (method === "v4/conversation/subscribe") {
      subscribes.push(String(params.topic));
      return { result: { ack: { subscriptionId: "six-test-1" } } };
    }
    return inner(id, method, params);
  };
  let nextId = 0;
  const acpSidByZcodeSid = new Map<string, string>();
  const sessionCwds = new Map<string, string>();
  const server = {
    acpSidByZcodeSid,
    sessionCwds,
    nextId: () => ++nextId,
    ensureBackend: async () => backend,
    resolveAcpSid: (zid: string) => acpSidByZcodeSid.get(zid),
  } as unknown as ZcodeAcpServer;
  return { server, reads, subscribes, acpSidByZcodeSid, sessionCwds };
}

function fakeBackend(): ZcodeBackend {
  return {
    isDead: false,
    request: async () => ({ result: {} }),
    send: () => {},
    pollServerRequests: () => [],
    registerEventListener: () => {},
    unregisterEventListener: () => {},
  } as unknown as ZcodeBackend;
}

function row(taskId: string): Record<string, unknown> | undefined {
  return db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as
    | Record<string, unknown>
    | undefined;
}

function rowsOf(taskId: string): Array<{ workspace_key: string }> {
  return db
    .prepare("SELECT workspace_key FROM tasks WHERE task_id = ? ORDER BY workspace_key")
    .all(taskId) as Array<{ workspace_key: string }>;
}

function metaOf(taskId: string): Record<string, unknown> {
  return JSON.parse(String(row(taskId)?.meta_json ?? "{}")) as Record<string, unknown>;
}

/** Feed one sessions-index frame through the bridge's v4 reader path. */
function pushFrame(
  workspacePath: string,
  payload: Record<string, unknown>,
): void {
  ingestV4Frame({
    kind: "complete",
    logicalFrameId: "lf-1",
    logicalFrameOrdinal: 1,
    topic: `sessions-index/${workspacePath}`,
    frame: { topic: `sessions-index/${workspacePath}`, payload },
  });
}

const upsert = (sessionId: string, extra: Record<string, unknown> = {}) => ({
  kind: "deltas",
  deltas: [
    {
      op: "session.upserted",
      session: {
        sessionId,
        title: "主题核对探针一句话回复",
        titleSource: "generated",
        lastOutcome: "completed",
        createdAt: T0,
        lastActivityAt: T0 + MINUTE_MS,
        ...extra,
      },
    },
  ],
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  mkdirSync(path.dirname(DB_PATH), { recursive: true });
  db = new DatabaseSync(DB_PATH);
  db.exec(TASKS_DDL);
  db.exec("INSERT INTO hosts (host_id, kind) VALUES ('local', 'local')");
  db.prepare(
    "INSERT INTO projects (project_id, host_id, name, position, created_at, updated_at) " +
      "VALUES (?, 'local', 'bolo', 0, ?, ?)",
  ).run(PROJECT_ID, T0, T0);
  db.prepare(
    "INSERT INTO project_roots (project_id, root_path, position, is_primary) VALUES (?, ?, 0, 1)",
  ).run(PROJECT_ID, PROJECT_ROOT);
});

afterEach(() => {
  db?.close();
  rmSync(DB_PATH, { force: true });
  vi.useRealTimers();
});

describe("app-session-mirror", () => {
  it("seeds a rebased session's row under the project root from the create answer alone", async () => {
    const backend = fakeBackend();
    // The create answer: session header plus the settings the row displays.
    const snapshot: MaterializationSnapshot = {
      session: {
        sessionId: "zs_1",
        title: "",
        titleSource: "first_input",
        mode: "build",
        createdAt: T0,
        updatedAt: T0,
      },
      settings: {
        model: { current: { providerId: "account:acct", modelId: "GLM-5.4" } },
        thoughtLevel: { current: "max" },
      },
      messages: [],
    };
    const { server, acpSidByZcodeSid, sessionCwds, subscribes, reads } = fakeServer(backend, {
      read: () => snapshot,
    });
    startAppSessionMirror(server);
    acpSidByZcodeSid.set("zs_1", "acp_1");
    // The create adopted the backend's directory (the project root); the
    // editor was opened on a repository inside it.
    sessionCwds.set("acp_1", PROJECT_ROOT);

    await noteCreatedSession(server, "acp_1", "zs_1", { editorDir: SESSION_DIR, snapshot });

    // Seeding is no backend round trip: nothing read, no stream followed yet
    // (that starts with the first turn's end).
    expect(reads).toEqual([]);
    expect(subscribes).toEqual([]);
    const r = row("zs_1")!;
    expect(r).toMatchObject({
      workspace_key: PROJECT_ROOT,
      workspace_path: PROJECT_ROOT,
      root_path: SESSION_DIR,
      project_id: PROJECT_ID,
      host_id: "local",
      handoff_pending: 8,
      mode: "build",
      model: "account:acct/GLM-5.4",
      cli_title_source: "first_input",
      cli_created_at: T0,
      cli_updated_at: T0,
    });
    expect(JSON.parse(String(r.meta_json))).toMatchObject({
      taskId: "zs_1",
      workspacePath: PROJECT_ROOT,
      mode: "build",
      provider: "glm",
      thoughtLevel: "max",
    });
    stopAppSessionMirror(server);
  });

  it("mirrors index frames into the fact columns — and only for sessions this bridge drives", async () => {
    const backend = fakeBackend();
    const { server, acpSidByZcodeSid, sessionCwds } = fakeServer(backend);
    startAppSessionMirror(server);
    resetAppSessionMirror(server);
    acpSidByZcodeSid.set("zs_1", "acp_1");
    sessionCwds.set("acp_1", PROJECT_ROOT);
    // A row as noteCreatedSession would leave it after creation.
    await noteCreatedSession(server, "acp_1", "zs_1", { snapshot: {} });

    pushFrame(PROJECT_ROOT, {
      kind: "deltas",
      deltas: [
        {
          op: "session.upserted",
          session: {
            sessionId: "zs_1",
            title: "镜像实验进行中",
            titleSource: "generated",
            lastOutcome: "completed",
            createdAt: T0,
            lastActivityAt: T0 + 5 * MINUTE_MS,
          },
        },
        {
          op: "session.upserted",
          session: {
            sessionId: "zs_foreign",
            title: "someone else's session",
            titleSource: "generated",
            createdAt: T0,
            lastActivityAt: T0,
          },
        },
      ],
    });
    await vi.waitFor(() => expect(row("zs_1")?.cli_last_outcome).toBe("completed"));

    expect(row("zs_1")).toMatchObject({
      title: "镜像实验进行中",
      cli_title: "镜像实验进行中",
      cli_title_source: "generated",
      cli_last_outcome: "completed",
      task_status: "completed",
      cli_updated_at: T0 + 5 * MINUTE_MS,
    });
    // The App owns its own sessions; a frame about one must not create a row.
    expect(row("zs_foreign")).toBeUndefined();
    stopAppSessionMirror(server);
  });

  it("applies a snapshot's summaries the same way as deltas", async () => {
    const backend = fakeBackend();
    const { server, acpSidByZcodeSid, sessionCwds } = fakeServer(backend);
    startAppSessionMirror(server);
    resetAppSessionMirror(server);
    acpSidByZcodeSid.set("zs_1", "acp_1");
    sessionCwds.set("acp_1", PROJECT_ROOT);
    await noteCreatedSession(server, "acp_1", "zs_1", { snapshot: {} });

    // What a (re)subscription answers first: everything the store already knows.
    pushFrame(PROJECT_ROOT, { kind: "snapshot", snapshot: { sessions: [upsert("zs_1").deltas[0].session] } });
    await vi.waitFor(() => expect(row("zs_1")?.cli_last_outcome).toBe("completed"));

    expect(row("zs_1")).toMatchObject({ cli_title_source: "generated", task_status: "completed" });
    stopAppSessionMirror(server);
  });

  it("carries a rebased subdirectory session's facts through the project topic, keeping the editor's directory", async () => {
    const backend = fakeBackend();
    const snapshot: MaterializationSnapshot = {
      session: { sessionId: "zs_sub", title: "", titleSource: "default", mode: "build", createdAt: T0, updatedAt: T0 },
      settings: { model: { current: { providerId: "deepseek", modelId: "deepseek-flash" } } },
      messages: [],
    };
    const { server, acpSidByZcodeSid, sessionCwds, subscribes } = fakeServer(backend, {
      read: () => snapshot,
    });
    startAppSessionMirror(server);
    resetAppSessionMirror(server);
    acpSidByZcodeSid.set("zs_sub", "acp_sub");
    sessionCwds.set("acp_sub", PROJECT_ROOT);
    await noteCreatedSession(server, "acp_sub", "zs_sub", { editorDir: SESSION_DIR, snapshot });
    // The first turn ends: the fact stream of the workspace the session
    // lives in is followed from here.
    await refreshSessionPresentation(server, "zs_sub");
    expect(subscribes).toEqual([`sessions-index/${PROJECT_ROOT}`]);

    pushFrame(PROJECT_ROOT, upsert("zs_sub"));
    await vi.waitFor(() => expect(row("zs_sub")?.cli_last_outcome).toBe("completed"));

    // Facts land on the project row; the row still names the directory the
    // editor was opened on (the App's placement of a worktree-style task).
    expect(row("zs_sub")).toMatchObject({
      workspace_key: PROJECT_ROOT,
      workspace_path: PROJECT_ROOT,
      root_path: SESSION_DIR,
      project_id: PROJECT_ID,
      title: "主题核对探针一句话回复",
      cli_title_source: "generated",
      cli_last_outcome: "completed",
      task_status: "completed",
      cli_updated_at: T0 + MINUTE_MS,
      model: "deepseek/deepseek-flash",
    });
    stopAppSessionMirror(server);
  });

  it("keys a session the backend kept in a subdirectory under that directory", async () => {
    const backend = fakeBackend();
    const snapshot: MaterializationSnapshot = {
      session: { sessionId: "zs_legacy", title: "", titleSource: "default", mode: "build", createdAt: T0, updatedAt: T0 },
      settings: { model: { current: { providerId: "deepseek", modelId: "deepseek-flash" } } },
      messages: [],
    };
    const { server, acpSidByZcodeSid, sessionCwds, subscribes } = fakeServer(backend, {
      read: () => snapshot,
    });
    startAppSessionMirror(server);
    resetAppSessionMirror(server);
    acpSidByZcodeSid.set("zs_legacy", "acp_legacy");
    // A resume keeps the directory the session was persisted with (an older
    // bridge's or the extension's subdirectory session): the backend's record
    // is the root authority, so that is where the row must live.
    sessionCwds.set("acp_legacy", SESSION_DIR);

    await noteCreatedSession(server, "acp_legacy", "zs_legacy", { snapshot });
    await refreshSessionPresentation(server, "zs_legacy");
    pushFrame(SESSION_DIR, upsert("zs_legacy"));
    await vi.waitFor(() => expect(row("zs_legacy")?.cli_last_outcome).toBe("completed"));

    // Followed under its own directory — that is where the backend publishes it.
    expect(subscribes).toEqual([`sessions-index/${SESSION_DIR}`]);
    // Under the project root the App could list it but never open it
    // (`project.session-lineage-invalid`); under its own directory it opens.
    expect(row("zs_legacy")).toMatchObject({
      workspace_key: SESSION_DIR,
      workspace_path: SESSION_DIR,
      root_path: SESSION_DIR,
      project_id: null,
      cli_title: "主题核对探针一句话回复",
      cli_last_outcome: "completed",
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE workspace_key = ?").get(PROJECT_ROOT)).toEqual({ n: 0 });
    stopAppSessionMirror(server);
  });

  it("moves a row an older placement left under another workspace instead of colliding", async () => {
    const backend = fakeBackend();
    const snapshot: MaterializationSnapshot = {
      session: { sessionId: "zs_legacy", title: "", titleSource: "default", mode: "build", createdAt: T0, updatedAt: T0 },
      settings: { model: { current: { providerId: "deepseek", modelId: "deepseek-flash" } } },
      messages: [],
    };
    const { server, acpSidByZcodeSid, sessionCwds } = fakeServer(backend, { read: () => snapshot });
    startAppSessionMirror(server);
    resetAppSessionMirror(server);
    acpSidByZcodeSid.set("zs_legacy", "acp_legacy");
    sessionCwds.set("acp_legacy", SESSION_DIR);
    // What a bridge that keyed the row by the enclosing project left behind.
    db.prepare(
      "INSERT INTO tasks (workspace_key, workspace_path, task_id, title, created_at, updated_at, host_id," +
        " root_path, project_id, handoff_pending, cli_title, cli_created_at)" +
        " VALUES (?, ?, 'zs_legacy', '旧标题', ?, ?, 'local', ?, ?, 8, '旧标题', ?)",
    ).run(PROJECT_ROOT, PROJECT_ROOT, T0, T0, SESSION_DIR, PROJECT_ID, T0);

    await noteCreatedSession(server, "acp_legacy", "zs_legacy", { snapshot });
    pushFrame(SESSION_DIR, upsert("zs_legacy"));
    await vi.waitFor(() => expect(row("zs_legacy")?.cli_last_outcome).toBe("completed"));

    // One row, now where the backend can answer for it.
    expect(rowsOf("zs_legacy")).toEqual([{ workspace_key: SESSION_DIR }]);
    expect(row("zs_legacy")).toMatchObject({
      workspace_path: SESSION_DIR,
      root_path: SESSION_DIR,
      project_id: null,
      host_id: "local",
      mode: "build",
      model: "deepseek/deepseek-flash",
      cli_title: "主题核对探针一句话回复",
      cli_last_outcome: "completed",
    });
    stopAppSessionMirror(server);
  });

  it("keeps applying an unchanged summary after a failed write instead of swallowing it", async () => {
    const backend = fakeBackend();
    const { server, acpSidByZcodeSid, sessionCwds } = fakeServer(backend);
    startAppSessionMirror(server);
    resetAppSessionMirror(server);
    acpSidByZcodeSid.set("zs_1", "acp_1");
    sessionCwds.set("acp_1", PROJECT_ROOT);
    await noteCreatedSession(server, "acp_1", "zs_1", { snapshot: {} });

    const summary = upsert("zs_1", { title: "终态标题" });
    // A write that cannot reach the index is dropped, not remembered.
    db.close();
    rmSync(DB_PATH, { force: true });
    pushFrame(PROJECT_ROOT, summary);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The backend repeats nothing new — the very same summary must now land.
    db = new DatabaseSync(DB_PATH);
    db.exec(TASKS_DDL);
    pushFrame(PROJECT_ROOT, summary);
    await vi.waitFor(() => expect(row("zs_1")?.cli_last_outcome).toBe("completed"));
    expect(row("zs_1")).toMatchObject({ cli_title: "终态标题", cli_title_source: "generated", workspace_key: PROJECT_ROOT });
    stopAppSessionMirror(server);
  });

  it("tombstones a row when the backend removes the session", async () => {
    const backend = fakeBackend();
    const { server, acpSidByZcodeSid, sessionCwds } = fakeServer(backend);
    startAppSessionMirror(server);
    acpSidByZcodeSid.set("zs_1", "acp_1");
    sessionCwds.set("acp_1", PROJECT_ROOT);
    await noteCreatedSession(server, "acp_1", "zs_1", { snapshot: {} });

    pushFrame(PROJECT_ROOT, {
      kind: "deltas",
      deltas: [{ op: "session.removed", sessionId: "zs_1" }],
    });
    await vi.waitFor(() => expect(row("zs_1")?.deleted).toBe(1));

    expect(row("zs_1")).toMatchObject({ deleted: 1, cli_deleted: 1, handoff_pending: 8 & ~1 });
    stopAppSessionMirror(server);
  });

  it("refreshSessionPresentation writes the snapshot's display fields and the text index", async () => {
    const backend = fakeBackend();
    const { server, acpSidByZcodeSid, sessionCwds } = fakeServer(backend, {
      read: () => ({
        session: { sessionId: "zs_1", title: "t", mode: "yolo", createdAt: T0, updatedAt: T0 },
        settings: {
          model: { current: { providerId: "account:acct", modelId: "GLM-5.4" } },
          thoughtLevel: { current: "high" },
        },
        projection: { lastError: { code: "1308", message: "usage limit" } },
        messages: [
          { info: { role: "user" }, parts: [{ type: "text", text: "介绍一下这个仓库" }] },
          { info: { role: "assistant" }, parts: [{ type: "text", text: "这是" }, { type: "text", text: "一个仓库" }] },
          { info: { role: "tool" }, parts: [{ type: "text", text: "tool output must not index" }] },
        ],
      }),
    });
    startAppSessionMirror(server);
    acpSidByZcodeSid.set("zs_1", "acp_1");
    sessionCwds.set("acp_1", PROJECT_ROOT);
    await noteCreatedSession(server, "acp_1", "zs_1", { snapshot: {} });

    await refreshSessionPresentation(server, "zs_1");

    const r = row("zs_1")!;
    expect(r).toMatchObject({ mode: "yolo", model: "account:acct/GLM-5.4" });
    // Assistant text parts join into one entry; user parts stay separate.
    expect(String(r.searchable_text)).toBe("介绍一下这个仓库\n这是一个仓库");
    expect(JSON.parse(String(r.meta_json))).toMatchObject({
      mode: "yolo",
      model: "account:acct/GLM-5.4",
      thoughtLevel: "high",
      lastError: { code: "1308", message: "usage limit" },
    });
    stopAppSessionMirror(server);
  });

  it("clears a stale failure and a stale model once a later read no longer carries them", async () => {
    let failing = true;
    let withModel = true;
    const backend = fakeBackend();
    const { server, acpSidByZcodeSid, sessionCwds } = fakeServer(backend, {
      read: () => ({
        session: { sessionId: "zs_1", title: "t", mode: "build", createdAt: T0, updatedAt: T0 },
        settings: withModel ? { model: { current: { providerId: "deepseek", modelId: "deepseek-flash" } } } : {},
        projection: failing ? { lastError: { type: "rate_limit", detail: "" } } : {},
        messages: [],
      }),
    });
    startAppSessionMirror(server);
    acpSidByZcodeSid.set("zs_1", "acp_1");
    sessionCwds.set("acp_1", PROJECT_ROOT);
    await noteCreatedSession(server, "acp_1", "zs_1", { snapshot: {} });

    await refreshSessionPresentation(server, "zs_1");
    // The App files the backend's type under `code`, and leaves an empty
    // detail (or an absent message) out of the meta.
    expect(metaOf("zs_1")["lastError"]).toEqual({ code: "rate_limit" });
    expect(row("zs_1")?.model).toBe("deepseek/deepseek-flash");

    failing = false;
    withModel = false;
    await refreshSessionPresentation(server, "zs_1");
    expect(metaOf("zs_1")).not.toHaveProperty("lastError");
    expect(row("zs_1")?.model).toBeNull();
    stopAppSessionMirror(server);
  });
});
