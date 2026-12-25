/**
 * Tests for the read half of the appControl protocol (src/handlers/app-control.ts).
 *
 * The backend is scripted (what matters is the reply the bridge writes back);
 * the listing's tombstone and rename overlays run against the real
 * `node:sqlite` on the desktop App's tasks schema — that filter IS the
 * behavior under test, a fake store would only assert itself.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DatabaseSync as SQLite } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

import type { ZcodeBackend } from "../src/backend/client.js";
import type { ZcodeMessage } from "../src/backend/types.js";
import { sessionControlEnabled } from "../src/config/user-config.js";
import { answerAppControl } from "../src/handlers/app-control.js";
import type { ZcodeAcpServer } from "../src/server.js";
import { ZCODE_CREDS_PATH } from "../src/utils.js";

const WORKSPACE = "/test/project-app-control";
const CALLER = "sess_caller";
const INDEX_PATH = path.join(path.dirname(ZCODE_CREDS_PATH), "tasks-index.sqlite");
const T0 = 1_797_000_000_000;
// `session/list` answers the most recent sessions, 50 unless told otherwise.
const BACKEND_DEFAULT_LIST_LIMIT = 50;

function removeIndexFiles(): void {
  for (const file of [INDEX_PATH, `${INDEX_PATH}-wal`, `${INDEX_PATH}-shm`]) {
    rmSync(file, { force: true });
  }
}

function withRawDb<T>(fn: (db: SQLite) => T): T {
  mkdirSync(path.dirname(INDEX_PATH), { recursive: true });
  const db = new DatabaseSync(INDEX_PATH);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function seedIndex(rows: Array<{ taskId: string; deleted?: number; renamed?: string }>): void {
  withRawDb((db) => {
    db.exec(
      "CREATE TABLE tasks (" +
        "workspace_key TEXT, workspace_path TEXT, workspace_identity TEXT, task_id TEXT, " +
        "title TEXT, task_status TEXT, provider TEXT, mode TEXT, model TEXT, " +
        "created_at INTEGER, updated_at INTEGER, unread_at INTEGER, pinned INTEGER, " +
        "archived INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0, title_overridden INTEGER DEFAULT 0, " +
        "meta_json TEXT, searchable_text TEXT, PRIMARY KEY (workspace_key, task_id))",
    );
    for (const row of rows) {
      db.prepare(
        "INSERT INTO tasks (workspace_key, workspace_path, task_id, title, created_at, updated_at, deleted, title_overridden) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        WORKSPACE,
        WORKSPACE,
        row.taskId,
        row.renamed ?? row.taskId,
        T0,
        T0,
        row.deleted ?? 0,
        row.renamed === undefined ? 0 : 1,
      );
    }
  });
}

interface BackendSessionRow {
  sessionId: string;
  title?: string | null;
  updatedAt?: number;
  workspacePath?: string;
}

function makeSubject(rows: BackendSessionRow[], histories: Record<string, ZcodeMessage[]> = {}) {
  const replies: Array<{ id: unknown; reply: unknown }> = [];
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const backend = {
    isDead: false,
    request: vi.fn(async (id: number, method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (method === "session/list") {
        const wanted = Array.isArray(params.sessionIds)
          ? new Set(params.sessionIds as string[])
          : undefined;
        return {
          id,
          result: {
            sessions: rows
              .filter((row) => wanted === undefined || wanted.has(row.sessionId))
              .slice(0, Number(params.limit ?? BACKEND_DEFAULT_LIST_LIMIT))
              .map((row) => ({
                sessionId: row.sessionId,
                ...(row.title !== undefined ? { title: row.title } : {}),
                updatedAt: row.updatedAt,
                workspace: { workspacePath: row.workspacePath ?? WORKSPACE },
              })),
          },
        };
      }
      if (method === "session/messages") {
        // The backend's own forward paging: start after the cursor, hand out `limit`.
        const all = histories[String(params.sessionId)] ?? null;
        if (all === null) return { id, error: { message: "Session not found" } };
        const cursorIndex = params.afterMessageId
          ? all.findIndex((message) => message.info.messageId === params.afterMessageId)
          : -1;
        // A forward cursor it no longer holds is refused, not read as the first page.
        if (params.afterMessageId && cursorIndex < 0) {
          return { id, error: { message: "Message cursor is no longer available" } };
        }
        const start = cursorIndex >= 0 ? cursorIndex + 1 : 0;
        return { id, result: { messages: all.slice(start, start + Number(params.limit)) } };
      }
      return { id, error: { message: `unexpected backend call ${method}` } };
    }),
    sendReply: (id: unknown, reply: unknown) => replies.push({ id, reply }),
  } as unknown as ZcodeBackend;
  let nextId = 0;
  const server = {
    acpSidByZcodeSid: new Map([[CALLER, "acp-caller"]]),
    sessionCwds: new Map([["acp-caller", WORKSPACE]]),
    pendingTurns: new Map(),
    nextId: () => ++nextId,
    ensureBackend: async () => backend,
    resolveAcpSid: (zcodeSid: string) => (zcodeSid === CALLER ? "acp-caller" : undefined),
  } as unknown as ZcodeAcpServer;
  return { server, backend, replies, calls };
}

type Subject = ReturnType<typeof makeSubject>;

async function ask(
  subject: Subject,
  method: string,
  input: Record<string, unknown>,
  caller = CALLER,
): Promise<unknown> {
  await answerAppControl(subject.server, subject.backend, {
    id: 7,
    method: `appControl/${method}`,
    params: { callerSessionId: caller, callId: "call-1", input },
  });
  expect(subject.replies).toHaveLength(1);
  expect(subject.replies[0]!.id).toBe(7);
  return subject.replies[0]!.reply;
}

const refOf = (sessionId: string, workspacePath = WORKSPACE) => ({
  kind: "app",
  workspacePath,
  sessionId,
});

beforeEach(() => {
  removeIndexFiles();
});

afterEach(() => {
  removeIndexFiles();
});

describe("appControl/listSessions", () => {
  it("lists the workspace's live sessions behind the listing's tombstone and rename overlays", async () => {
    seedIndex([
      { taskId: "sess_b", deleted: 1 },
      { taskId: "sess_a", renamed: "用户改过的标题" },
    ]);
    const subject = makeSubject([
      { sessionId: "sess_a", title: "后端标题", updatedAt: T0 },
      { sessionId: "sess_b", title: "已删除", updatedAt: T0 },
      { sessionId: "sess_c", title: null },
    ]);
    expect(await ask(subject, "listSessions", {})).toEqual({
      ok: true,
      result: {
        sessions: [
          {
            session: refOf("sess_a"),
            title: "用户改过的标题",
            status: "unknown",
            availableActions: ["readSession"],
            updatedAt: new Date(T0).toISOString(),
          },
          {
            session: refOf("sess_c"),
            title: "",
            status: "unknown",
            availableActions: ["readSession"],
          },
        ],
        searchScope: {
          scopes: [{ kind: "app", scope: "workspace", workspacePath: WORKSPACE }],
          unavailableSources: [],
        },
      },
    });
    // One listing, scoped to the caller's workspace and not cut to the backend's default window.
    expect(subject.calls).toEqual([
      {
        method: "session/list",
        params: { workspace: expect.anything(), limit: Number.MAX_SAFE_INTEGER },
      },
    ]);
  });

  it("searches and pages past the backend's default window of the most recent sessions", async () => {
    const count = BACKEND_DEFAULT_LIST_LIMIT + 10;
    // Most recent first, the order the backend answers in.
    const rows = Array.from({ length: count }, (_, index) => ({
      sessionId: `sess_${index}`,
      title: index === count - 1 ? "oldest" : `session ${index}`,
    }));
    const subject = makeSubject(rows);
    const byTitle = (await ask(subject, "listSessions", { query: "oldest" })) as {
      result: { sessions: Array<{ session: { sessionId: string } }> };
    };
    expect(byTitle.result.sessions.map((session) => session.session.sessionId)).toEqual([
      `sess_${count - 1}`,
    ]);
    subject.replies.length = 0;
    const firstPage = (await ask(subject, "listSessions", {
      limit: BACKEND_DEFAULT_LIST_LIMIT,
    })) as { result: { nextCursor?: string } };
    expect(firstPage.result.nextCursor).toBe(`offset:${BACKEND_DEFAULT_LIST_LIMIT}`);
  });

  it("filters by title and pages by offset", async () => {
    const rows = ["fix login", "Fix parser", "write docs"].map((title, index) => ({
      sessionId: `sess_${index}`,
      title,
    }));
    const subject = makeSubject(rows);
    const first = (await ask(subject, "listSessions", { query: "FIX", limit: 1 })) as {
      result: { sessions: Array<{ session: { sessionId: string } }>; nextCursor?: string };
    };
    expect(first.result.sessions.map((session) => session.session.sessionId)).toEqual(["sess_0"]);
    expect(first.result.nextCursor).toBe("offset:1");
    subject.replies.length = 0;
    const second = (await ask(subject, "listSessions", {
      query: "FIX",
      limit: 1,
      cursor: "offset:1",
    })) as {
      result: { sessions: Array<{ session: { sessionId: string } }>; nextCursor?: string };
    };
    expect(second.result.sessions.map((session) => session.session.sessionId)).toEqual(["sess_1"]);
    expect(second.result).not.toHaveProperty("nextCursor");
  });

  it("refuses what it cannot honor: a project filter, archived modes other than exclude, an invented cursor", async () => {
    const subject = makeSubject([{ sessionId: "sess_a" }]);
    for (const [input, code] of [
      [{ project: { kind: "app", projectId: "p1" } }, "invalid_input"],
      [{ archived: "only" }, "unavailable"],
      [{ archived: "include" }, "unavailable"],
      [{ cursor: "page-2" }, "invalid_input"],
    ] as const) {
      subject.replies.length = 0;
      expect(await ask(subject, "listSessions", input)).toMatchObject({
        ok: false,
        error: { code },
      });
    }
    expect(subject.calls).toEqual([]);
  });

  it("refuses a caller it does not drive", async () => {
    const subject = makeSubject([{ sessionId: "sess_a" }]);
    expect(await ask(subject, "listSessions", {}, "sess_other")).toEqual({
      ok: false,
      error: { code: "forbidden", message: "The calling session is not driven by this bridge" },
    });
    expect(subject.calls).toEqual([]);
  });

  it("reports a failed listing as unavailable, with the cause", async () => {
    const subject = makeSubject([]);
    subject.backend.request = vi.fn(async () => ({ error: { message: "store offline" } }));
    expect(await ask(subject, "listSessions", {})).toEqual({
      ok: false,
      error: {
        code: "unavailable",
        message: "zcode-acp failed to answer listSessions: zcode list failed: store offline",
      },
    });
  });
});

describe("appControl/readSession", () => {
  // The wire shape of `session/messages`: the id rides `info.messageId`.
  const messages = [
    {
      info: { messageId: "m1", role: "user" },
      parts: [
        { type: "text", text: "看看" },
        { type: "text", text: "这段" },
      ],
    },
    {
      info: { messageId: "m2", role: "assistant" },
      parts: [
        { type: "tool", tool: "Read", state: {} },
        { type: "text", text: "done" },
      ],
    },
    { info: { messageId: "m3", role: "user" }, parts: [{ type: "text", text: "third" }] },
  ] as unknown as ZcodeMessage[];

  it("answers view=messages with text-only entries, read forward off session/messages", async () => {
    const subject = makeSubject(
      [{ sessionId: "sess_a", title: "旧的会话", updatedAt: T0, workspacePath: "/test/other" }],
      { sess_a: messages },
    );
    expect(
      await ask(subject, "readSession", { sessionId: "sess_a", view: "messages", limit: 2 }),
    ).toEqual({
      ok: true,
      result: {
        view: "messages",
        session: refOf("sess_a", "/test/other"),
        messages: [
          { id: "m1", role: "user", text: "看看\n这段" },
          { id: "m2", role: "assistant", text: "done" },
        ],
        nextCursor: "m2",
      },
    });
    expect(subject.calls.map((call) => call.method)).toEqual(["session/list", "session/messages"]);
    // One message more than the page is how "more follow" is detected — the
    // desktop host's own read asks the same way.
    expect(subject.calls[1]!.params).toEqual({
      sessionId: "sess_a",
      limit: 3,
      direction: "forward",
    });
  });

  it("follows the cursor to the next page and stops at the end", async () => {
    const subject = makeSubject([{ sessionId: "sess_a" }], { sess_a: messages });
    const reply = (await ask(subject, "readSession", {
      sessionId: "sess_a",
      view: "messages",
      limit: 2,
      cursor: "m2",
    })) as { result: { messages: unknown[]; nextCursor?: string } };
    expect(reply.result.messages).toEqual([{ id: "m3", role: "user", text: "third" }]);
    expect(reply.result).not.toHaveProperty("nextCursor");
    expect(subject.calls[1]!.params).toEqual({
      sessionId: "sess_a",
      afterMessageId: "m2",
      limit: 3,
      direction: "forward",
    });
  });

  it("reports a cursor the backend no longer holds as unavailable, with the cause", async () => {
    const subject = makeSubject([{ sessionId: "sess_a" }], { sess_a: messages });
    expect(
      await ask(subject, "readSession", {
        sessionId: "sess_a",
        view: "messages",
        cursor: "m-gone",
      }),
    ).toEqual({
      ok: false,
      error: {
        code: "unavailable",
        message: "session/messages failed: Message cursor is no longer available",
      },
    });
  });

  it("accepts the id spelled out as a session reference", async () => {
    const subject = makeSubject([{ sessionId: "sess_a" }], { sess_a: [messages[2]!] });
    const reply = (await ask(subject, "readSession", {
      session: refOf("sess_a"),
      view: "messages",
    })) as { result: { messages: unknown[] } };
    expect(reply.result.messages).toEqual([{ id: "m3", role: "user", text: "third" }]);
  });

  it("answers view=summary under the rename overlay, without reading the history", async () => {
    seedIndex([{ taskId: "sess_a", renamed: "用户改过的标题" }]);
    const subject = makeSubject([{ sessionId: "sess_a", title: "后端标题", updatedAt: T0 }]);
    const server = subject.server as unknown as { pendingTurns: Map<string, { zcodeSid: string }> };
    server.pendingTurns.set("t1", { zcodeSid: "sess_a" });
    expect(await ask(subject, "readSession", { sessionId: "sess_a", view: "summary" })).toEqual({
      ok: true,
      result: {
        view: "summary",
        summary: {
          session: refOf("sess_a"),
          title: "用户改过的标题",
          status: "running",
          availableActions: ["readSession"],
          updatedAt: new Date(T0).toISOString(),
        },
      },
    });
    expect(subject.calls.map((call) => call.method)).toEqual(["session/list"]);
  });

  it("refuses a session the App deleted while the backend still lists it", async () => {
    seedIndex([{ taskId: "sess_a", deleted: 1 }]);
    const subject = makeSubject([{ sessionId: "sess_a" }], { sess_a: [messages[2]!] });
    expect(await ask(subject, "readSession", { sessionId: "sess_a", view: "messages" })).toEqual({
      ok: false,
      error: {
        code: "invalid_input",
        message: "No session sess_a: deleted, or never created in this ZCode",
      },
    });
    expect(subject.calls).toEqual([]);
  });

  it("refuses an id the backend no longer lists, without touching the history", async () => {
    const subject = makeSubject([{ sessionId: "sess_a" }]);
    expect(
      await ask(subject, "readSession", { sessionId: "sess_gone", view: "messages" }),
    ).toMatchObject({
      ok: false,
      error: {
        code: "invalid_input",
        message: "No session sess_gone: deleted, or never created in this ZCode",
      },
    });
    expect(subject.calls.map((call) => call.method)).toEqual(["session/list"]);
  });

  it("refuses a request that names no session", async () => {
    const subject = makeSubject([]);
    expect(await ask(subject, "readSession", { view: "summary" })).toMatchObject({
      ok: false,
      error: { code: "invalid_input" },
    });
    expect(subject.calls).toEqual([]);
  });

  it("reports a failed history read as unavailable", async () => {
    const subject = makeSubject([{ sessionId: "sess_a" }]);
    expect(
      await ask(subject, "readSession", { sessionId: "sess_a", view: "messages" }),
    ).toMatchObject({
      ok: false,
      error: { code: "unavailable", message: "session/messages failed: Session not found" },
    });
  });
});

describe("the rest of the appControl family", () => {
  it("answers listProjects with nothing searched", async () => {
    const subject = makeSubject([]);
    expect(await ask(subject, "listProjects", {})).toEqual({
      ok: true,
      result: { projects: [], searchScope: { scopes: [], unavailableSources: [] } },
    });
  });

  it("refuses every write method without touching the backend", async () => {
    const subject = makeSubject([]);
    for (const method of [
      "createSession",
      "forkSession",
      "sendToSession",
      "waitSessions",
      "interruptSession",
      "renameSession",
      "openSession",
      "setSessionArchived",
      "setSessionPinned",
    ]) {
      subject.replies.length = 0;
      expect(await ask(subject, method, {})).toEqual({
        ok: false,
        error: { code: "unavailable", message: `zcode-acp does not serve ${method}` },
      });
    }
    expect(subject.calls).toEqual([]);
  });

  it("refuses a method outside the family the same way, without touching the backend", async () => {
    const subject = makeSubject([]);
    expect(await ask(subject, "renameTypo", {})).toEqual({
      ok: false,
      error: { code: "unavailable", message: "zcode-acp does not serve renameTypo" },
    });
    expect(subject.calls).toEqual([]);
  });

  it("acknowledges a cancel", async () => {
    const subject = makeSubject([]);
    await answerAppControl(subject.server, subject.backend, {
      id: 9,
      method: "appControl/cancel",
      params: { callerSessionId: CALLER, callId: "call-1" },
    });
    expect(subject.replies).toEqual([{ id: 9, reply: { cancelled: false } }]);
  });

  it("still answers exactly once when a handler throws", async () => {
    const subject = makeSubject([]);
    subject.server.resolveAcpSid = () => {
      throw new Error("index locked");
    };
    expect(await ask(subject, "listSessions", {})).toMatchObject({
      ok: false,
      error: {
        code: "unavailable",
        message: "zcode-acp failed to answer listSessions: index locked",
      },
    });
  });
});

describe("sessionControlEnabled", () => {
  let configRoot = "";
  const writeConfig = (body: string): NodeJS.ProcessEnv => {
    const base = path.join(configRoot, "config");
    mkdirSync(path.join(base, "zcode-acp"), { recursive: true });
    writeFileSync(path.join(base, "zcode-acp", "config.json"), body, "utf8");
    return { XDG_CONFIG_HOME: base };
  };

  beforeEach(() => {
    configRoot = mkdtempSync(path.join(tmpdir(), "zcode-acp-session-control-"));
  });

  afterEach(() => {
    rmSync(configRoot, { recursive: true, force: true });
  });

  it("is off unless asked for", () => {
    expect(sessionControlEnabled({ XDG_CONFIG_HOME: configRoot })).toBe(false);
  });

  it("reads sessionControl.enabled from the user config, which wins over the env", () => {
    expect(sessionControlEnabled(writeConfig('{"sessionControl":{"enabled":true}}'))).toBe(true);
    expect(
      sessionControlEnabled({ XDG_CONFIG_HOME: configRoot, ZCODE_ACP_SESSION_CONTROL: "1" }),
    ).toBe(true);
    expect(
      sessionControlEnabled({
        ...writeConfig('{"sessionControl":{"enabled":false}}'),
        ZCODE_ACP_SESSION_CONTROL: "1",
      }),
    ).toBe(false);
  });
});
