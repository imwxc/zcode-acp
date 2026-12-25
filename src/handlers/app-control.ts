/**
 * Read half of the backend's appControl protocol.
 *
 * A session created with `appControlEnabled: true` gets the model-facing
 * session tools (ListSessions, ReadSession, CreateSession, …). Each call
 * arrives here as an `appControl/<method>` request:
 *   { callerSessionId, callId, turnId?, input }
 * answered `{ ok: true, result }` or `{ ok: false, error: { code, message } }`.
 *
 * The desktop host answers all twelve methods from its own stores. The bridge
 * serves the three reads off the backend's own session store: the listing is
 * the ACP listing (tombstone and rename overlays included), a read by id asks
 * `session/list` / `session/messages` for that one session and applies the
 * same overlays to it. The rest is refused: a refused call fails that tool
 * call with the message, nothing else.
 */

import { log } from "../utils.js";
import { APP_CONTROL_PREFIX, type ZcodeBackend } from "../backend/client.js";
import type { ServerRequest } from "../backend/adapter.js";
import type { ZcodeListResult, ZcodeMessage } from "../backend/types.js";
import type { ZcodeAcpServer } from "../server.js";
import { isTaskDeleted, readTaskTitle } from "../tasks-index.js";
import { listSessions, toIso } from "./session.js";

const CANCEL_METHOD = `${APP_CONTROL_PREFIX}cancel`;

// The backend's own session-control owner pages by `offset:<n>` with this
// default; the appControl schemas cap `limit` at the ceiling below.
const PAGE_CURSOR_PREFIX = "offset:";
const PAGE_CURSOR_RE = /^offset:(0|[1-9][0-9]*)$/;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

// Same budget the ACP listing uses for both reads; the backend gives a client
// 60s to answer an appControl call.
const SESSION_LIST_TIMEOUT_MS = 15_000;
const SESSION_READ_TIMEOUT_MS = 15_000;

// The three codes a refusal needs, out of the backend's closed set.
type RefusalCode = "invalid_input" | "forbidden" | "unavailable";

type AppControlReply =
  { ok: true; result: unknown } | { ok: false; error: { code: RefusalCode; message: string } };

type AppControlParams = Record<string, unknown>;

type SessionSummary = {
  sessionId: string;
  workspacePath: string;
  title: string;
  updatedAt?: string;
};

/** A refusal on its way up to the reply; the message is what the model reads. */
class Refused extends Error {
  constructor(readonly reply: Extract<AppControlReply, { ok: false }>) {
    super(reply.error.message);
  }
}

function refuse(code: RefusalCode, message: string): Refused {
  return new Refused({ ok: false, error: { code, message } });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The workspace a `callerSessionId` is driven from. */
function callerCwd(server: ZcodeAcpServer, params: AppControlParams): string {
  const caller = params["callerSessionId"];
  const acpSid = typeof caller === "string" ? server.resolveAcpSid(caller) : undefined;
  const cwd = acpSid ? server.sessionCwds.get(acpSid) : undefined;
  if (!cwd) throw refuse("forbidden", "The calling session is not driven by this bridge");
  return cwd;
}

/** `limit` arrives schema-checked (1–200); a cursor is whatever the model passes back. */
function pageSizeOf(input: Record<string, unknown>): number {
  return Math.min((input["limit"] as number | undefined) ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
}

/** `offset:<n>` + `limit`, as the backend's own owner pages. */
function pageOf(input: Record<string, unknown>): { offset: number; limit: number } {
  const cursor = input["cursor"];
  if (cursor !== undefined && !(typeof cursor === "string" && PAGE_CURSOR_RE.test(cursor))) {
    throw refuse("invalid_input", "Invalid page cursor");
  }
  return {
    offset: typeof cursor === "string" ? Number(cursor.slice(PAGE_CURSOR_PREFIX.length)) : 0,
    limit: pageSizeOf(input),
  };
}

function nextCursorOf(
  total: number,
  page: { offset: number; limit: number },
): { nextCursor?: string } {
  const end = page.offset + page.limit;
  return end < total ? { nextCursor: `${PAGE_CURSOR_PREFIX}${end}` } : {};
}

async function backendRequest<T>(
  server: ZcodeAcpServer,
  backend: ZcodeBackend,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
): Promise<T> {
  const resp = await backend.request(server.nextId(), method, params, timeoutMs);
  if (resp.error)
    throw refuse("unavailable", `${method} failed: ${resp.error.message ?? "unknown error"}`);
  return (resp.result ?? {}) as T;
}

/** The app session reference every result schema carries (`fP`). */
function sessionRef(sessionId: string, workspacePath: string) {
  return { kind: "app" as const, workspacePath, sessionId };
}

function summaryOf(server: ZcodeAcpServer, summary: SessionSummary) {
  const running = [...server.pendingTurns.values()].some(
    (turn) => turn.zcodeSid === summary.sessionId,
  );
  return {
    session: sessionRef(summary.sessionId, summary.workspacePath),
    title: summary.title,
    status: running ? ("running" as const) : ("unknown" as const),
    availableActions: ["readSession"],
    ...(summary.updatedAt ? { updatedAt: summary.updatedAt } : {}),
  };
}

async function onListProjects(): Promise<AppControlReply> {
  // The bridge keeps no project index: nothing was searched, so no scope is claimed.
  return {
    ok: true,
    result: { projects: [], searchScope: { scopes: [], unavailableSources: [] } },
  };
}

async function onListSessions(
  server: ZcodeAcpServer,
  _backend: ZcodeBackend,
  params: AppControlParams,
): Promise<AppControlReply> {
  const cwd = callerCwd(server, params);
  const input = isRecord(params["input"]) ? params["input"] : {};
  if (input["project"] !== undefined) {
    throw refuse("invalid_input", "zcode-acp has no project index — list without a project filter");
  }
  // The ACP listing hides archived sessions, so only the default `exclude` holds.
  if (input["archived"] !== undefined && input["archived"] !== "exclude") {
    throw refuse("unavailable", "zcode-acp does not index archived sessions");
  }
  const page = pageOf(input);
  const query = typeof input["query"] === "string" ? input["query"].trim().toLowerCase() : "";
  // Unbounded: the backend otherwise answers just its most recent 50 sessions.
  const { sessions } = await listSessions(server, { cwd }, Number.MAX_SAFE_INTEGER);
  const matched = query
    ? sessions.filter((session) => (session.title ?? "").toLowerCase().includes(query))
    : sessions;
  return {
    ok: true,
    result: {
      sessions: matched.slice(page.offset, page.offset + page.limit).map((session) =>
        summaryOf(server, {
          sessionId: session.sessionId,
          workspacePath: session.cwd || cwd,
          title: session.title ?? "",
          updatedAt: session.updatedAt ?? undefined,
        }),
      ),
      ...nextCursorOf(matched.length, page),
      searchScope: {
        scopes: [{ kind: "app", scope: "workspace", workspacePath: cwd }],
        unavailableSources: [],
      },
    },
  };
}

/** `sessionId`, or the same id spelled out as a `session` reference. */
function sessionTargetOf(input: Record<string, unknown>): string {
  const direct = input["sessionId"];
  if (typeof direct === "string" && direct) return direct;
  const reference = input["session"];
  const nested = isRecord(reference) ? reference["sessionId"] : undefined;
  if (typeof nested === "string" && nested) return nested;
  throw refuse("invalid_input", "Provide exactly one of session or sessionId");
}

/** One history entry, the way the desktop host projects it: text parts only,
 * one per line. */
function messageEntry(message: ZcodeMessage) {
  const id = String(message.info.messageId ?? message.info.id);
  return {
    id,
    role: message.info.role,
    text: message.parts
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text)
      .join("\n"),
  };
}

async function onReadSession(
  server: ZcodeAcpServer,
  backend: ZcodeBackend,
  params: AppControlParams,
): Promise<AppControlReply> {
  const cwd = callerCwd(server, params);
  const input = isRecord(params["input"]) ? params["input"] : {};
  const sessionId = sessionTargetOf(input);
  const noSession = () =>
    refuse("invalid_input", `No session ${sessionId}: deleted, or never created in this ZCode`);
  // The backend's listing leaves out what it deleted itself; the App's
  // tombstone covers a session the App deleted while the backend holds it.
  if (await isTaskDeleted(sessionId)) throw noSession();
  const listed = await backendRequest<ZcodeListResult>(
    server,
    backend,
    "session/list",
    { sessionIds: [sessionId] },
    SESSION_LIST_TIMEOUT_MS,
  );
  const found = listed.sessions?.find((session) => session.sessionId === sessionId);
  if (!found) throw noSession();
  const renamed = await readTaskTitle(sessionId);
  const summary = summaryOf(server, {
    sessionId,
    workspacePath: found.workspace?.workspacePath || cwd,
    title: renamed?.overridden ? (renamed.title ?? "") : (found.title ?? ""),
    updatedAt: toIso(found.updatedAt),
  });
  if (input["view"] === "summary") return { ok: true, result: { view: "summary", summary } };

  // The desktop host's own read: `session/messages` forward reads a COLD
  // session straight off the store, where `session/read` would demand the
  // target's runtime be resident. One extra message tells whether a page
  // continues; the cursor is the last id handed out.
  const cursor = input["cursor"];
  const limit = pageSizeOf(input);
  const page = await backendRequest<{ messages?: ZcodeMessage[] }>(
    server,
    backend,
    "session/messages",
    {
      sessionId,
      ...(cursor ? { afterMessageId: cursor } : {}),
      limit: limit + 1,
      direction: "forward",
    },
    SESSION_READ_TIMEOUT_MS,
  );
  const shown = (page.messages ?? []).slice(0, limit).map(messageEntry);
  const more = (page.messages ?? []).length > limit && shown.length > 0;
  return {
    ok: true,
    result: {
      view: "messages",
      session: summary.session,
      messages: shown,
      ...(more ? { nextCursor: shown.at(-1)!.id } : {}),
    },
  };
}

const READ_METHODS: Record<
  string,
  (
    server: ZcodeAcpServer,
    backend: ZcodeBackend,
    params: AppControlParams,
  ) => Promise<AppControlReply>
> = {
  listProjects: onListProjects,
  listSessions: onListSessions,
  readSession: onReadSession,
};

/**
 * Answer one `appControl/*` request where it arrived (the session tool is
 * blocked on this reply). A method it does not serve, a handler that throws,
 * a failed backend call — the backend still gets exactly one reply.
 */
export async function answerAppControl(
  server: ZcodeAcpServer,
  backend: ZcodeBackend,
  req: ServerRequest,
): Promise<void> {
  let reply: AppControlReply | { cancelled: boolean };
  if (req.method === CANCEL_METHOD) {
    // A read already in flight finishes on its own; there is nothing to abort.
    reply = { cancelled: false };
  } else {
    const method = req.method.slice(APP_CONTROL_PREFIX.length);
    const handler = READ_METHODS[method];
    try {
      reply = handler
        ? await handler(server, backend, (req.params ?? {}) as AppControlParams)
        : refuse("unavailable", `zcode-acp does not serve ${method}`).reply;
    } catch (e) {
      reply =
        e instanceof Refused
          ? e.reply
          : refuse(
              "unavailable",
              `zcode-acp failed to answer ${method}: ${e instanceof Error ? e.message : String(e)}`,
            ).reply;
    }
    log(`app-control: ${method} → ${reply.ok ? "ok" : reply.error.code}`);
  }
  try {
    backend.sendReply(req.id, reply);
  } catch {
    /* backend gone — nothing to answer */
  }
}
