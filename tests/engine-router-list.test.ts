/**
 * `session/list` through the engine router: a list that names its engines
 * (`params._meta.zcode.engines`) gets ZCode's rows at once, with no other engine
 * started or waited for; the engines a list does ask for are started and their
 * rows merged into the answer, each within the list budget.
 */

import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

import type { EngineProfile, EngineRegistry } from "../src/engines/registry.js";
import { EngineRouter, type EngineRouterOptions } from "../src/relay/engine-router.js";
import type { Frame } from "../src/relay/hosted-relay.js";

const CWD = "/work/repo";
// Long enough that a list held for an engine that never answers is still held when the test looks.
const LIST_BUDGET_MS = 10_000;
// How long a frame that should come at once may take.
const AT_ONCE_MS = 2_000;

function registry(): EngineRegistry {
  const profiles = new Map<string, EngineProfile>([
    ["zcode", { kind: "zcode", label: "ZCode", shortName: "zcode", builtin: true, spawn: null }],
    ["pi", { kind: "pi", label: "Pi", shortName: "pi", builtin: true, spawn: { command: "pi", args: [], env: {} } }],
    ["dsh", { kind: "dsh", label: "DeepSeek Harness", shortName: "dsh", builtin: true, spawn: { command: "dsh", args: ["--profile", "acp"], env: {} } }],
  ]);
  return { profiles, rejected: [], get: (kind) => profiles.get(kind), kinds: () => [...profiles.keys()] };
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + AT_ONCE_MS;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("the frame the test waits for never came");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * A router between a fake editor and a fake ZCode engine, over in-memory streams.
 * A relay it starts is a child that never speaks, so that engine's rows are "on their way" for the whole budget.
 */
function harness() {
  const spawnRelay = vi.fn(() => spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: "pipe" }));
  const router = new EngineRouter({
    hooks: { cwd: () => CWD, retireOnEngine: async () => undefined },
    registry,
    spawnRelay,
    listBudgetMs: LIST_BUDGET_MS,
    env: {},
  } as EngineRouterOptions);
  const toEditor: Frame[] = [];
  const toEngine: Frame[] = [];
  let fromEditor!: ReadableStreamDefaultController<Frame>;
  const stream = router.wrap({
    readable: new ReadableStream<Frame>({ start: (controller) => { fromEditor = controller; } }),
    writable: new WritableStream<Frame>({ write: (frame) => { toEditor.push(frame); } }),
  } as unknown as Parameters<EngineRouter["wrap"]>[0]);
  const engine = stream.writable.getWriter();
  void stream.readable.pipeTo(new WritableStream<Frame>({ write: (frame) => { toEngine.push(frame); } }));

  /** The editor asks; the frame reaches the engine. */
  const ask = async (id: number, method: string, params: Frame) => {
    fromEditor.enqueue({ jsonrpc: "2.0", id, method, params });
    await until(() => toEngine.some((frame) => frame.id === id));
  };
  const answer = (id: number, result: unknown) => engine.write({ jsonrpc: "2.0", id, result } as Frame);
  const editorHas = (id: number) => toEditor.find((frame) => frame.id === id);

  // A v1 connection: the only kind that is offered the other engines' rows.
  const connect = async () => {
    await ask(1, "initialize", { protocolVersion: 1, clientInfo: { name: "test-editor", version: "0" }, clientCapabilities: {} });
    await answer(1, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } });
    await until(() => !!editorHas(1));
  };
  const zcodeRows = [{ sessionId: "sess_1", cwd: CWD, title: "one" }];
  const list = async (id: number, meta?: Frame) => {
    await ask(id, "session/list", { cwd: CWD, ...(meta ? { _meta: meta } : {}) });
    await answer(id, { sessions: zcodeRows });
  };
  const spawnedKinds = () => spawnRelay.mock.calls.map((call) => call[0]).sort();
  return { router, spawnRelay, connect, list, editorHas, spawnedKinds, zcodeRows };
}

const onlyZcode = { zcode: { engines: ["zcode"] } };

describe("EngineRouter session/list engines", () => {
  it("answers with ZCode's rows at once when the list names ZCode only: no other engine is started or waited for", async () => {
    const h = harness();
    try {
      await h.connect();
      await h.list(2, onlyZcode);
      await until(() => !!h.editorHas(2));
      expect(h.editorHas(2)).toEqual({ jsonrpc: "2.0", id: 2, result: { sessions: h.zcodeRows } });
      expect(h.spawnRelay).not.toHaveBeenCalled();
      expect(h.router.hostedRelays()).toHaveLength(0);
    } finally {
      h.router.stop();
    }
  });

  it("holds the answer for the other engines a list does not exclude", async () => {
    const h = harness();
    try {
      await h.connect();
      await h.list(2);
      await until(() => h.spawnedKinds().length === 2);
      expect(h.spawnedKinds()).toEqual(["dsh", "pi"]);
      // Both are silent: the answer waits for the budget, which the test does not.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(h.editorHas(2)).toBeUndefined();
      // Stopping them ends the wait with ZCode's rows alone.
      h.router.stop();
      await until(() => !!h.editorHas(2));
      expect(h.editorHas(2)).toEqual({ jsonrpc: "2.0", id: 2, result: { sessions: h.zcodeRows } });
    } finally {
      h.router.stop();
    }
  });

  it("narrows the engines it starts and waits for to the ones the list names", async () => {
    const h = harness();
    try {
      await h.connect();
      await h.list(2, { zcode: { engines: ["zcode", "pi", "not-an-engine"] } });
      await until(() => h.spawnedKinds().length === 1);
      expect(h.spawnedKinds()).toEqual(["pi"]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(h.editorHas(2)).toBeUndefined();
    } finally {
      h.router.stop();
    }
  });
});
