/**
 * The App's session-fact pipeline, mirrored on the bridge's own backend link.
 *
 * The desktop App's list is fed by its Electron host subscribing to the
 * backend's `sessions-index/<workspace>` topic (a seeded snapshot, then
 * `session.upserted` / `session.removed` deltas per conversation change) and
 * mirroring each summary into tasks-index.sqlite. That subscription is
 * per-process — a session created by ANOTHER backend process (this bridge)
 * never enters the App host's stream, which is why an editor-driven
 * conversation stayed invisible until the App re-read the store.
 *
 * This module subscribes to the same topic on this bridge's own backend
 * connection, for the workspaces its sessions live in. The summaries are
 * authoritative (the backend's own view of title/titleSource, activity time
 * and outcome — including the LLM-generated title that lands seconds after
 * the first turn), so the rows it writes are the same rows the App would have
 * written for a session it created itself. Presentation (mode/model/
 * thoughtLevel/searchable text) comes from a `session/read`, exactly like the
 * App's `syncSnapshotAndBroadcast` path.
 *
 * Both start when a turn of this bridge ends (`refreshSessionPresentation`),
 * the first moment the bridge has anything of its own to publish: the
 * backend's first snapshot then already carries what the session holds.
 * Materializing a session (create/resume/fork) only seeds its row.
 *
 * One subscription per (backend generation, workspace): the backend indexes
 * per workspace and seeds the stream from its store, so a bridge restart
 * (whose sessions are resumed/created afresh) simply subscribes again.
 *
 * Both the subscription and the row's placement key off the session's
 * directory AS THE BACKEND RECORDS IT (`server.sessionCwds` after a create
 * or resume adopted it): the backend publishes a session only under that
 * workspace, and the App opens a row by asking for the same path.
 */

import type { ZcodeBackend } from "./backend/client.js";
import type { ZcodeReadResult } from "./backend/types.js";
import { baseModeFromSettings } from "./config/options.js";
import type { ZcodeAcpServer } from "./server.js";
import {
  applySessionDeleted,
  applySessionFacts,
  applySessionPresentation,
  recordCreatedSession,
  SEARCHABLE_TEXT_MAX_CHARS,
  type SessionFacts,
  type SessionPresentation,
} from "./tasks-index.js";
import { log, warn } from "./utils.js";
import { onSessionsIndexFrames } from "./v2/queue.js";

/** The v4 connection id this module's subscriptions register under. */
const MIRROR_CONNECTION_ID = "zcode-acp-app-mirror";

/** `session/read` budget — a cold session cold-resumes before answering. */
const READ_TIMEOUT_MS = 15_000;

/** One live sessions-index subscription. */
interface IndexSubscription {
  backend: ZcodeBackend;
  subscriptionId: string;
}

/** Per-server sessions-index subscriptions (a catalog probe's throwaway
 *  server and the real one coexist; each re-subscribes on its own backend). */
const subscriptionsByServer = new WeakMap<ZcodeAcpServer, Map<string, IndexSubscription>>();

/** Fact tuple last applied per session — the frames repeat unchanged fields
 *  (running phase ticks, activity bumps), and an unchanged tuple would only
 *  rewrite the same row. */
const lastFacts = new Map<string, string>();

/** Servers frames are dispatched to; every one filters by its own sessions,
 *  so a frame can only touch rows of the bridge that drives it. */
const mirrors = new Set<ZcodeAcpServer>();

/** Frames apply one at a time, in arrival order: handled concurrently, a
 *  summary that waits out a busy lock could commit after a newer one and
 *  leave the row on the older title/outcome. */
let frameChain: Promise<void> = Promise.resolve();
let frameConsumerRegistered = false;

/** The backend's sessions-index summary (fields this module consumes). */
interface IndexSummary {
  sessionId?: unknown;
  title?: unknown;
  titleSource?: unknown;
  lastOutcome?: unknown;
  createdAt?: unknown;
  lastActivityAt?: unknown;
  parentSessionId?: unknown;
}

/**
 * Start (or re-point) the mirror for one server instance. Registers the
 * process-wide frame consumer once; every backend generation re-subscribes
 * through {@link ensureWorkspaceMirror}.
 */
export function startAppSessionMirror(server: ZcodeAcpServer): void {
  mirrors.add(server);
  if (frameConsumerRegistered) return;
  frameConsumerRegistered = true;
  onSessionsIndexFrames((payload) => {
    frameChain = frameChain
      .then(() => handleIndexPayload(payload))
      .catch((e) =>
        log(`app-mirror: frame handling failed: ${e instanceof Error ? e.message : String(e)}`),
      );
  });
}

async function handleIndexPayload(payload: Record<string, unknown>): Promise<void> {
  const removals: string[] = [];
  const summaries: IndexSummary[] = [];
  if (payload.kind === "snapshot") {
    const snapshot = payload.snapshot as { sessions?: unknown } | undefined;
    if (Array.isArray(snapshot?.sessions)) summaries.push(...(snapshot.sessions as IndexSummary[]));
  } else if (payload.kind === "deltas" && Array.isArray(payload.deltas)) {
    for (const raw of payload.deltas) {
      const op = raw as { op?: unknown; session?: IndexSummary; sessionId?: unknown };
      if (op.op === "session.upserted" && op.session) summaries.push(op.session);
      else if (op.op === "session.removed" && typeof op.sessionId === "string") {
        removals.push(op.sessionId);
      }
    }
  }
  // Removals are store-wide facts: apply once, not once per server.
  for (const sessionId of removals) await applySessionDeleted(sessionId);
  for (const server of mirrors) {
    for (const summary of summaries) await mirrorSummary(server, summary);
  }
}

/** Mirror one summary — only for sessions THIS bridge drives (the App owns
 *  the rest, and its own host stream keeps those fresh). The row is keyed by
 *  the session's backend directory as this bridge recorded it, never by the
 *  frame's topic: that path is what the App sends back to open the row. */
async function mirrorSummary(server: ZcodeAcpServer, summary: IndexSummary): Promise<void> {
  const sessionId = typeof summary.sessionId === "string" ? summary.sessionId : "";
  if (!sessionId || !server.acpSidByZcodeSid.has(sessionId)) return;
  const sessionDir = sessionDirOf(server, sessionId);
  if (!sessionDir) return;
  const facts: SessionFacts = {
    taskId: sessionId,
    workspacePath: sessionDir,
    title: typeof summary.title === "string" ? summary.title : "",
    ...(typeof summary.titleSource === "string" ? { titleSource: summary.titleSource } : {}),
    ...(typeof summary.lastOutcome === "string" ? { lastOutcome: summary.lastOutcome } : {}),
    createdAt: numberOr(summary.createdAt, 0),
    lastActivityAt: numberOr(summary.lastActivityAt, Date.now()),
    ...(typeof summary.parentSessionId === "string"
      ? { parentSessionId: summary.parentSessionId }
      : {}),
  };
  const signature = JSON.stringify([
    facts.title,
    facts.titleSource,
    facts.lastOutcome,
    facts.createdAt,
    facts.lastActivityAt,
    facts.workspacePath,
  ]);
  if (lastFacts.get(sessionId) === signature) return;
  // Remembered only once written: a failed write must not swallow the retry
  // the backend's next identical summary would otherwise provide.
  if (await applySessionFacts(facts)) lastFacts.set(sessionId, signature);
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * Subscribe this backend generation to a workspace's sessions-index topic —
 * the workspace being the session's directory as the backend records it,
 * the only one the backend publishes the session under. Idempotent per
 * (backend, workspace); failures log and leave the next call to retry (a
 * session without the mirror still lists — its row comes from
 * `recordCreatedSession`/presentation refreshes alone).
 */
export async function ensureWorkspaceMirror(
  server: ZcodeAcpServer,
  workspacePath: string,
): Promise<void> {
  if (!workspacePath) return;
  let backend: ZcodeBackend;
  try {
    backend = await server.ensureBackend();
  } catch (e) {
    log(`app-mirror: backend unavailable: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  const existing = subscriptionsByServer.get(server);
  const sub = existing?.get(workspacePath);
  if (sub && sub.backend === backend) return;
  try {
    const resp = await backend.request(
      server.nextId(),
      "v4/conversation/subscribe",
      {
        topic: `sessions-index/${workspacePath}`,
        connectionId: MIRROR_CONNECTION_ID,
        clientMode: "desktop-continuous",
      },
      READ_TIMEOUT_MS,
    );
    if (resp.error) {
      warn(`app-mirror: sessions-index subscribe failed: ${resp.error.message ?? "unknown error"}`);
      return;
    }
    const ack = (resp.result ?? {}) as { ack?: { subscriptionId?: string } };
    const map = existing ?? new Map<string, IndexSubscription>();
    map.set(workspacePath, {
      backend,
      subscriptionId: ack.ack?.subscriptionId ?? "",
    });
    if (!existing) subscriptionsByServer.set(server, map);
    log(`app-mirror: subscribed sessions-index/${workspacePath}`);
  } catch (e) {
    warn(`app-mirror: sessions-index subscribe threw: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** What the App's row presentation is built from: a create/resume/fork answer
 *  (session header + settings) or a `session/read` (those plus messages). */
export type MaterializationSnapshot = Pick<ZcodeReadResult, "session" | "projection" | "messages"> & {
  settings?: Record<string, unknown>;
};

/** The App's `buildPresentationFromSnapshot`: display fields from a read. */
function buildPresentation(snapshot: MaterializationSnapshot): SessionPresentation {
  const settings = snapshot.settings;
  const presentation: SessionPresentation = {};
  const mode = snapshot.session?.mode ?? baseModeFromSettings(settings);
  if (typeof mode === "string" && mode) presentation.mode = mode;
  // model and lastError are always assigned, an absent value included: the
  // write merges over the row's stored meta, so a key left out would keep a
  // stale selection or a stale failure on a session that has since recovered.
  presentation.model = latestMessageModelRef(snapshot) ?? settingsModelRef(settings);
  const thought = (settings?.thoughtLevel as { current?: unknown } | undefined)?.current;
  if (typeof thought === "string" && thought) presentation.thoughtLevel = thought;
  const lastError = snapshot.projection?.lastError;
  presentation.lastError = lastError
    ? {
        // The App stores the backend's type under `code` when it names no code.
        ...(lastError.code || lastError.type ? { code: lastError.code ?? lastError.type } : {}),
        ...(lastError.detail ? { detail: lastError.detail } : {}),
        ...(lastError.attribution ? { attribution: lastError.attribution } : {}),
        message: lastError.message,
      }
    : undefined;
  const target = (snapshot.projection as { target?: unknown } | undefined)?.target;
  if (target !== undefined) presentation.target = target === null ? null : fromZCodeGoal(target as Record<string, unknown>);
  return presentation;
}

/** The App's `fromZCodeGoal`: the projection's goal, in the meta shape the
 *  sidebar renders (sessionID/targetID/time). */
function fromZCodeGoal(goal: Record<string, unknown>): Record<string, unknown> {
  return {
    sessionID: goal.sessionId,
    targetID: goal.targetId,
    objective: goal.objective,
    summaryTitle: goal.summaryTitle,
    status: goal.status,
    tokenBudget: goal.tokenBudget,
    tokensUsed: goal.tokensUsed,
    timeUsedSeconds: goal.timeUsedSeconds,
    time: { created: goal.createdAt, updated: goal.updatedAt },
  };
}

/** `${providerId}/${modelId}` — the App's model-picker format for task rows. */
function modelRefOf(selection: { providerId?: unknown; modelId?: unknown } | undefined):
  | string
  | undefined {
  const providerId = typeof selection?.providerId === "string" ? selection.providerId : "";
  const modelId = typeof selection?.modelId === "string" ? selection.modelId : "";
  return providerId && modelId ? `${providerId}/${modelId}` : undefined;
}

/** The App's `resolveLatestMessageModelSelection`: the newest message that
 *  names a model decides the row's model (settings are only the fallback). */
function latestMessageModelRef(snapshot: MaterializationSnapshot): string | undefined {
  const messages = snapshot.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const ref = modelRefOf(messages[i]?.info?.model as { providerId?: unknown; modelId?: unknown });
    if (ref) return ref;
  }
  return undefined;
}

function settingsModelRef(settings: Record<string, unknown> | undefined): string | undefined {
  const current = (settings?.model as { current?: { providerId?: unknown; modelId?: unknown } } | undefined)
    ?.current;
  return modelRefOf(current);
}

/** The App's `buildSearchableTextFromSnapshot`: visible message text, capped. */
function buildSearchableText(read: ZcodeReadResult): string {
  const texts: string[] = [];
  let total = 0;
  for (const message of read.messages ?? []) {
    const info = message.info as {
      role?: unknown;
      synthetic?: unknown;
      semantics?: { transcriptVisibility?: unknown; uiVisibility?: unknown };
    };
    if (info.role !== "user" && info.role !== "assistant") continue;
    if (info.synthetic === true) continue;
    if (
      info.semantics?.transcriptVisibility === "hidden" ||
      info.semantics?.uiVisibility === "hidden"
    ) {
      continue;
    }
    const parts = (message.parts ?? [])
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text.trim())
      .filter((text) => text.length > 0);
    if (parts.length === 0) continue;
    for (const text of info.role === "assistant" ? [parts.join("")] : parts) {
      texts.push(text);
      total += text.length;
      if (total >= SEARCHABLE_TEXT_MAX_CHARS) break;
    }
    if (total >= SEARCHABLE_TEXT_MAX_CHARS) break;
  }
  return texts.join("\n").slice(0, SEARCHABLE_TEXT_MAX_CHARS);
}

/** One `session/read` against the backend; undefined on any failure. */
async function readSession(
  server: ZcodeAcpServer,
  zcodeSid: string,
): Promise<ZcodeReadResult | undefined> {
  try {
    const backend = await server.ensureBackend();
    const resp = await backend.request(
      server.nextId(),
      "session/read",
      { sessionId: zcodeSid, contentProfile: "index" },
      READ_TIMEOUT_MS,
    );
    if (resp.error) {
      log(`app-mirror: session/read failed for ${zcodeSid}: ${resp.error.message ?? ""}`);
      return undefined;
    }
    return (resp.result ?? {}) as ZcodeReadResult;
  } catch (e) {
    log(`app-mirror: session/read threw for ${zcodeSid}: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}

/** The directory a session was driven from (the workspace its index topic
 *  lives under). */
function sessionDirOf(server: ZcodeAcpServer, zcodeSid: string): string | undefined {
  const acpSid = server.resolveAcpSid(zcodeSid);
  return acpSid ? server.sessionCwds.get(acpSid) : undefined;
}

/**
 * Refresh one session's presentation row (mode/model/thoughtLevel/lastError/
 * target + searchable text) — the App's terminal-transition path — and bring
 * up the workspace's fact stream with it if it is not live yet.
 */
export async function refreshSessionPresentation(
  server: ZcodeAcpServer,
  zcodeSid: string,
): Promise<void> {
  const sessionDir = sessionDirOf(server, zcodeSid);
  if (!sessionDir) return;
  await ensureWorkspaceMirror(server, sessionDir);
  const read = await readSession(server, zcodeSid);
  if (!read) return;
  await applySessionPresentation(
    { taskId: zcodeSid, workspacePath: sessionDir },
    buildPresentation(read),
    buildSearchableText(read),
  );
}

/**
 * Seed a freshly materialized session's row. The display fields come from the
 * materialization answer itself (a create, resume or fork result already
 * carries the session header and settings), so seeding costs no backend call
 * at all. The message-text index, the fact stream and every later change
 * arrive with the turn-end refresh ({@link refreshSessionPresentation}), the
 * first moment this bridge has anything of its own to publish.
 * `editorDir` is the directory the editor was opened on, recorded as the
 * row's root_path when the session was created above it.
 */
export async function noteCreatedSession(
  server: ZcodeAcpServer,
  acpSid: string,
  zcodeSid: string,
  materialization: { editorDir?: string; snapshot: MaterializationSnapshot },
): Promise<void> {
  const sessionDir = server.sessionCwds.get(acpSid);
  if (!sessionDir) return;
  const { editorDir, snapshot } = materialization;
  const header = snapshot.session;
  const createdAt = numberOr(header?.createdAt, Date.now());
  const presentation = buildPresentation(snapshot);
  await recordCreatedSession({
    taskId: zcodeSid,
    workspacePath: sessionDir,
    ...(editorDir && editorDir !== sessionDir ? { rootPath: editorDir } : {}),
    title: typeof header?.title === "string" ? header.title : "",
    titleSource: typeof header?.titleSource === "string" ? header.titleSource : undefined,
    traceId: typeof header?.traceId === "string" ? header.traceId : undefined,
    createdAt,
    updatedAt: numberOr(header?.updatedAt, createdAt),
    ...(presentation.mode ? { mode: presentation.mode } : {}),
    ...(presentation.model ? { model: presentation.model } : {}),
    ...(presentation.thoughtLevel ? { thoughtLevel: presentation.thoughtLevel } : {}),
  });
}

/** Detach one server from frame dispatch (server disposal). */
export function stopAppSessionMirror(server: ZcodeAcpServer): void {
  mirrors.delete(server);
  subscriptionsByServer.delete(server);
}

/** Forget everything about the previous backend generation (its subscriptions
 *  died with the process; the next ensure re-subscribes). */
export function resetAppSessionMirror(server: ZcodeAcpServer): void {
  subscriptionsByServer.delete(server);
  lastFacts.clear();
}
