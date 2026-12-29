/**
 * `session/subagent_transcript` (a V1 client that advertised `subagents`):
 * a child's conversation so far as the updates it would have received live,
 * read off the mirror of the task the session tracks or off one started for
 * the read alone — which tells no client.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ZcodeBackend } from "../src/backend/client.js";
import type { ZcodeEvent } from "../src/backend/types.js";
import { ZcodeAcpServer } from "../src/server.js";
import { childTranscriptV1, resetBackgroundForTests } from "../src/v2/background.js";
import { ingestV4Frame, resetV4TrackerForTests } from "../src/v2/queue.js";
import { connectV2 } from "./v2-helpers.js";

const SESSION = "sess_v1";
const ZSID = "zs_v1";
const CHILD = "sess_subagent_agent_kid";
const TOPIC = `conversation/${CHILD}`;

function fakeBackend() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const listeners: Array<{ handleEvent: (e: ZcodeEvent) => void }> = [];
  let seq = 0;
  const ev = (type: string, payload: Record<string, unknown> = {}): ZcodeEvent =>
    ({ sessionId: ZSID, seq: ++seq, type, payload }) as ZcodeEvent;
  const backend = {
    isDead: false,
    request: async (_id: number, method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (method === "v4/conversation/subscribe") {
        return { result: { ack: { subscriptionId: `sub_${params.topic}`, mode: "snapshot" } } };
      }
      if (method === "session/read") {
        return { result: { projection: { status: "idle", contextUsed: 0 }, settings: {} } };
      }
      return { result: {} };
    },
    send: () => undefined,
    pollServerRequests: () => [],
    registerEventListener: (_sid: string, l: { handleEvent: (e: ZcodeEvent) => void }) => {
      listeners.push(l);
    },
    unregisterEventListener: (_sid: string, l: { handleEvent: (e: ZcodeEvent) => void }) => {
      const idx = listeners.indexOf(l);
      if (idx >= 0) listeners.splice(idx, 1);
    },
  } as unknown as ZcodeBackend;
  const push = (events: ZcodeEvent[]): void => {
    for (const e of events) for (const l of [...listeners]) l.handleEvent(e);
  };
  return { backend, calls, ev, push };
}

/** A V2 connection holds the parent: whatever a mirror emits lands on `client`. */
async function setup() {
  const fake = fakeBackend();
  const server = new ZcodeAcpServer();
  server.backend = fake.backend;
  server.registerSession(SESSION, ZSID);
  server.markBackendLoaded(SESSION);
  const client = await connectV2(server);
  server.clients.v2Handles()[0]!.attached.add(SESSION);
  await server.ensureBackgroundListener(ZSID);
  return { server, client, ...fake };
}

/** Let the listener's fire-and-forget handlers settle. */
const settle = () => new Promise<void>((r) => setTimeout(r, 40));

const subscribes = (calls: Array<{ method: string; params: Record<string, unknown> }>) =>
  calls.filter((c) => c.method === "v4/conversation/subscribe" && c.params.topic === TOPIC);

/** The child's conversation so far: its prompt, a reply, and a finished tool call. */
const ROWS = [
  { rowId: 1, kind: "userInput", entityId: "msg_u1", text: "look at the parser" },
  { rowId: 2, kind: "assistantText", entityId: "msg_a1", text: "Reading it first." },
  {
    rowId: 3,
    kind: "toolCall",
    entityId: "tool_1",
    toolCallId: "call_1",
    toolName: "Read",
    status: "success",
    input: { file_path: "/src/parser.ts" },
    output: "export function parse() {}",
    endedAt: 1,
  },
];

const snapshot = () =>
  ingestV4Frame({
    frame: {
      topic: TOPIC,
      payload: {
        kind: "snapshot",
        snapshot: {
          sessionId: CHILD,
          logEpoch: "e",
          revision: 1,
          rows: { window: ROWS },
          control: { phase: "running" },
        },
      },
    },
  });

const read = async (server: ZcodeAcpServer): Promise<Array<Record<string, unknown>>> =>
  (await childTranscriptV1(server, SESSION, CHILD)) as Array<Record<string, unknown>>;

beforeEach(() => vi.stubEnv("ZCODE_ACP_LANG", "en"));
afterEach(() => {
  vi.unstubAllEnvs();
  resetV4TrackerForTests();
  resetBackgroundForTests();
});

describe("session/subagent_transcript", () => {
  it("reads a child no mirror follows — one subscription, the snapshot as V1 updates, nothing told to clients", async () => {
    const { server, client, calls } = await setup();
    let answered = false;
    const pending = read(server).then((updates) => {
      answered = true;
      return updates;
    });
    await settle();
    // The read waits for the child's snapshot.
    expect(answered).toBe(false);
    expect(subscribes(calls)).toHaveLength(1);

    snapshot();
    expect(await pending).toEqual([
      {
        sessionUpdate: "user_message_chunk",
        messageId: "msg_u1",
        content: { type: "text", text: "look at the parser" },
      },
      {
        sessionUpdate: "agent_message_chunk",
        messageId: "msg_a1",
        content: { type: "text", text: "Reading it first." },
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_1",
        title: "Read",
        name: "Read",
        kind: "other",
        status: "completed",
        rawInput: { file_path: "/src/parser.ts" },
        rawOutput: "export function parse() {}",
        content: [
          { type: "content", content: { type: "text", text: "export function parse() {}" } },
        ],
      },
    ]);
    // A mirror for a read alone is silent: the connection holding the parent
    // heard neither the child's rows nor a subagent announcement.
    expect(client.sessionUpdates(CHILD)).toEqual([]);
    expect(client.updateKinds(SESSION)).not.toContain("subagent_update");
  });

  it("answers a later read off the same mirror, with what the child added since", async () => {
    const { server, calls } = await setup();
    const first = read(server);
    await settle();
    snapshot();
    expect(await first).toHaveLength(3);

    ingestV4Frame({
      frame: {
        topic: TOPIC,
        payload: {
          kind: "deltas",
          deltas: [{ op: "row.delta", rowId: 2, path: "text", append: " Then its tests." }],
        },
      },
    });
    const second = await read(server);
    expect(subscribes(calls)).toHaveLength(1);
    expect(second[1]).toMatchObject({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Reading it first. Then its tests." },
    });
  });

  it("reads off the mirror of the task the session tracks", async () => {
    const { server, client, calls, ev, push } = await setup();
    push([
      ev("session.updated", {
        taskId: "agent_kid",
        toolCallId: "call_a",
        taskKind: "subagent",
        status: "running",
        description: "research the parser",
        childSessionId: CHILD,
      }),
    ]);
    await settle();
    snapshot();

    const updates = await read(server);

    expect(subscribes(calls)).toHaveLength(1);
    expect(updates.map((u) => u.sessionUpdate)).toEqual([
      "user_message_chunk",
      "agent_message_chunk",
      "tool_call",
    ]);
    // Unlike a mirror for a read alone, this one is the live one.
    expect(client.sessionUpdates(CHILD).length).toBeGreaterThan(0);
  });
});
