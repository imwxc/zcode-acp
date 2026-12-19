import { usageWindowSize } from "../config/options.js";
import type { ZcodeAcpServer } from "../server.js";

interface ContextSnapshot {
  runtime?: {
    contextUsage?: {
      used: number;
      size: number;
      breakdown?: { source: string; chars: number }[];
      cache?: { hitRate: number | null };
    };
  };
  settings?: { model?: { current?: { providerId: string; modelId: string } } };
}

interface Composition {
  phase: "request" | "draft-preview";
  estimatedTokens: number;
  providerContextTokens?: number;
  model: { providerId: string; modelId: string; contextWindow: number | null };
  categories: { id: string; chars: number }[];
}

const USAGE_SNAPSHOT_TIMEOUT_MS = 15_000;

/** Read the desktop's session measurement. Token totals over the session's lifetime measure a different quantity. */
export async function sessionContextUsage(server: ZcodeAcpServer, sessionId: string) {
  const backendId = server.resolveSid(sessionId);
  if (!backendId) return { usage: null };
  const backend = await server.ensureBackend();
  // The backend computes the weighted cache rate across the messages included in the snapshot.
  const reply = await backend.request(
    server.nextId(),
    "session/read",
    { sessionId: backendId, contentProfile: "index" },
    USAGE_SNAPSHOT_TIMEOUT_MS,
  );
  if (reply.error) throw new Error(reply.error.message);
  const snapshot = reply.result as ContextSnapshot;
  const usage = snapshot.runtime?.contextUsage;
  let composition: Composition | undefined;
  if (!usage?.breakdown?.length) {
    // Older histories can lack a breakdown. The desktop runtime can measure the current input.
    const detail = await backend
      .request(
        server.nextId(),
        "v4/conversation/contextComposition",
        { sessionId: backendId },
        USAGE_SNAPSHOT_TIMEOUT_MS,
      )
      .catch(() => undefined);
    composition = (detail?.result as { composition?: Composition } | undefined)?.composition;
  }
  const used = usage?.used ?? composition?.providerContextTokens ?? composition?.estimatedTokens;
  if (used === undefined) return { usage: null };
  const model = snapshot.settings?.model?.current ?? composition?.model;
  const nativeSize = usage?.size ?? composition?.model.contextWindow;
  const size = model ? usageWindowSize(model.providerId, model.modelId, nativeSize) : nativeSize;
  if (!size) return { usage: null };
  return {
    usage: {
      used,
      size,
      ...(!usage && composition?.providerContextTokens === undefined && { estimated: true }),
      ...(composition
        ? {
            breakdown: composition.categories.map(({ id, chars }) => ({ source: id, chars })),
            breakdownPhase: composition.phase,
          }
        : { breakdown: usage?.breakdown?.map(({ source, chars }) => ({ source, chars })) }),
      ...(usage?.cache && { cache: { hitRate: usage.cache.hitRate } }),
    },
  };
}
