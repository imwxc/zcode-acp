import { describe, expect, it, vi } from "vitest";

import type { ZcodeBackend } from "../src/backend/client.js";
import { sessionContextUsage } from "../src/handlers/context-usage.js";
import { ZcodeAcpServer } from "../src/server.js";

describe("session/context_usage", () => {
  it("reads the selected alias and restores weighted cache usage from the complete index", async () => {
    const server = new ZcodeAcpServer();
    server.registerSession("editor-a", "backend-a");
    server.registerSession("editor-b", "backend-b");
    const request = vi.fn(async (_id: number, method: string, params: { sessionId: string }) => {
      expect(method).toBe("session/read");
      expect(params).toEqual({ sessionId: "backend-b", contentProfile: "index" });
      return {
        result: {
          messages: [{ text: "private session text" }],
          runtime: {
            contextUsage: {
              used: 33054,
              size: 1000000,
              breakdown: [{ source: "messages", chars: 900, label: "private message label" }],
              cache: { hitRate: 0.7, latestHitRate: 0.2, cacheRead: 735 },
            },
          },
        },
      };
    });
    server.backend = { request } as unknown as ZcodeBackend;

    expect(await sessionContextUsage(server, "editor-b")).toEqual({
      usage: {
        used: 33054,
        size: 1000000,
        breakdown: [{ source: "messages", chars: 900 }],
        cache: { hitRate: 0.7 },
      },
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(await sessionContextUsage(server, "backend-a")).toEqual({ usage: null });
    expect(await sessionContextUsage(server, "unknown")).toEqual({ usage: null });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      phase: "draft-preview",
      usage: { used: 9000, size: 200000, cache: { hitRate: 0 } },
      providerContextTokens: undefined,
      used: 9000,
      estimated: undefined,
    },
    {
      phase: "request",
      usage: undefined,
      providerContextTokens: 4900,
      used: 4900,
      estimated: undefined,
    },
    {
      phase: "draft-preview",
      usage: undefined,
      providerContextTokens: undefined,
      used: 4700,
      estimated: true,
    },
  ])("restores $phase composition with used=$used and estimated=$estimated", async (sample) => {
    const server = new ZcodeAcpServer();
    server.registerSession("editor", "backend");
    const request = vi.fn(async (_id: number, method: string, params: { sessionId: string }) => {
      expect(params.sessionId).toBe("backend");
      if (method === "session/read") return { result: { runtime: { contextUsage: sample.usage } } };
      expect(method).toBe("v4/conversation/contextComposition");
      return {
        result: {
          composition: {
            phase: sample.phase,
            estimatedTokens: 4700,
            providerContextTokens: sample.providerContextTokens,
            model: { providerId: "fixture", modelId: "m", contextWindow: 200000 },
            categories: [{ id: "reminders", chars: 100, items: [{ text: "private reminder" }] }],
          },
        },
      };
    });
    server.backend = { request } as unknown as ZcodeBackend;
    const { usage } = await sessionContextUsage(server, "editor");
    expect(usage).toEqual({
      used: sample.used,
      size: 200000,
      breakdown: [{ source: "reminders", chars: 100 }],
      breakdownPhase: sample.phase,
      ...(sample.estimated && { estimated: true }),
      ...(sample.usage && { cache: { hitRate: 0 } }),
    });
  });

  it("keeps a measured gauge on older backends without composition", async () => {
    const server = new ZcodeAcpServer();
    server.registerSession("editor", "backend");
    const request = vi
      .fn()
      .mockResolvedValueOnce({ result: { runtime: { contextUsage: { used: 100, size: 8000 } } } })
      .mockResolvedValueOnce({ error: { code: -32601, message: "Method not found" } });
    server.backend = { request } as unknown as ZcodeBackend;
    expect(await sessionContextUsage(server, "editor")).toEqual({
      usage: { used: 100, size: 8000 },
    });
  });
});
