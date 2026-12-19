import { z } from "zod";
import {
  accountProviderIdFor,
  codingPlanRequestAuthFor,
  oauthProjectTokenFamilyFor,
  resolveTeamRequestContext,
  startPlanRequestAuthFor,
} from "../config/account-provider.js";
import {
  CLIENT_SIGNING_BUNDLE_FLOOR,
  desktopBundleAtLeast,
} from "../config/deferred-probe-capability.js";
import { parseModelRefValue } from "../config/model-resolution.js";
import { resolveOfficialZCodeBaseUrl } from "../config/official-mcp-auth.js";
import { resolveOAuthProjectToken } from "../config/project-token.js";
import { readSelectedTeamContext, type TeamSelection } from "../config/team-plan-verdict.js";
import {
  fetchStartPlanBalance,
  parseStartPlanBalance,
  readZcodeAccountAuth,
} from "../quota/startplan.js";
import {
  isCodingPlanProvider,
  resetFamilyFor,
  resolveResetAuthorization,
} from "../settings/coding-plan.js";

type QuotaWindow = {
  label: string;
  remainingPercent: number;
  resetsAt?: number;
  expiresAt?: number;
};
type QuotaSnapshot = {
  state: "ready" | "unavailable" | "error";
  windows: QuotaWindow[];
  label?: string;
  resetCount?: number;
  message?: string;
};

const FULL_PERCENT = 100;
const REQUEST_TIMEOUT_MS = 15_000;
const MONITOR_PATH = "/api/monitor/usage/quota/limit";
const UNIT_HOUR = 3;
const UNIT_WEEK = 6;
const UNIT_MONTH = 5;
const FIVE_HOURS = 5;
const planWindow = z.object({
  type: z.string(),
  unit: z.number(),
  number: z.number().optional(),
  percentage: z.number().finite().nullish(),
  nextResetTime: z.number().positive().nullish(),
});
const planEnvelope = z.object({
  success: z.boolean().optional(),
  code: z.number().optional(),
  data: z.object({ level: z.string().nullish(), limits: z.array(z.unknown()) }),
});
const resetCard = z.object({ expire_at: z.number().finite().positive() });
const cardEnvelope = z.object({
  code: z.literal(0),
  data: z.object({
    available_five_hour_resets: z.array(resetCard),
    available_week_resets: z.array(resetCard),
  }),
});
const mcpEnvelope = z.object({
  code: z.literal(0),
  data: z.object({
    total_usage: z.object({ limit: z.number().positive(), remaining: z.number().finite() }),
    next_refresh_at: z.number().positive().optional(),
  }),
});

const unavailable = (message: string): QuotaSnapshot => ({
  state: "unavailable",
  windows: [],
  message,
});
const percent = (value: number): number => Math.max(0, Math.min(FULL_PERCENT, value));

async function readJson(url: string, headers: Record<string, string>): Promise<unknown> {
  const response = await fetch(url, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error("quota_request_failed");
  return response.json();
}

// The monitor can return tool usage first. Keep the same display order as ZCode.
const tokenLimits = ["TOKENS_LIMIT", "CREDIT_LIMIT"];
const desktopWindows = [
  { label: "5 小时额度", types: tokenLimits, unit: UNIT_HOUR, number: FIVE_HOURS },
  { label: "每周额度", types: tokenLimits, unit: UNIT_WEEK },
  { label: "每月工具调用", types: ["TIME_LIMIT"], unit: UNIT_MONTH, number: 1 },
];

function modelWindows(items: unknown[]): QuotaWindow[] {
  const limits = items.flatMap((item) => {
    const result = planWindow.safeParse(item);
    return result.success ? [result.data] : [];
  });
  return desktopWindows.flatMap(({ label, types, unit, number }) => {
    const limit = limits.find(
      (item) =>
        types.includes(item.type) &&
        unit === item.unit &&
        (number === undefined || item.number === number) &&
        item.percentage != null,
    );
    if (limit?.percentage == null) return [];
    return [
      {
        label,
        remainingPercent: percent(FULL_PERCENT - limit.percentage),
        ...(limit.nextResetTime && { resetsAt: limit.nextResetTime }),
      },
    ];
  });
}

async function accountExtras(providerId: string, team?: TeamSelection) {
  const auth = await resolveResetAuthorization(providerId);
  const origin = resolveOfficialZCodeBaseUrl();
  const scope: Record<string, string> = { "Bigmodel-Target-Type": team ? "TEAM" : "PERSONAL" };
  if (team) {
    scope["Bigmodel-Organization"] = team.organizationId;
    scope["Bigmodel-Project"] = team.projectId;
  }
  const base = { Authorization: auth.zcodeAuthorization };
  const [cards, mcp] = await Promise.all([
    readJson(origin + "/api/v1/coding-plan/reset/status", {
      ...base,
      ...scope,
      "X-Bigmodel-Authorization": auth.codingPlanAuthorization,
    })
      .then((value) => cardEnvelope.safeParse(value))
      .catch(() => undefined),
    readJson(origin + "/api/v1/mcp/usage", {
      ...base,
      ...(team?.family === "zai" ? {} : scope),
      "X-Bigmodel-Authorization":
        "Bearer " + auth.codingPlanAuthorization.replace(/^Bearer\s+/iu, ""),
    })
      .then((value) => mcpEnvelope.safeParse(value))
      .catch(() => undefined),
  ]);
  const inventory = cards?.success ? cards.data.data : undefined;
  const usage = mcp?.success ? mcp.data.data : undefined;
  return {
    resetCount:
      inventory &&
      [...inventory.available_five_hour_resets, ...inventory.available_week_resets].filter(
        (card) => card.expire_at > Date.now(),
      ).length,
    mcp: usage && {
      label: "官方 MCP",
      remainingPercent: percent(
        (usage.total_usage.remaining / usage.total_usage.limit) * FULL_PERCENT,
      ),
      ...(usage.next_refresh_at && { resetsAt: usage.next_refresh_at * 1000 }),
    },
  };
}

async function codingPlanQuota(providerId: string): Promise<QuotaSnapshot> {
  const family = resetFamilyFor(providerId);
  const selectedTeam = resolveTeamRequestContext(providerId);
  if (selectedTeam && !selectedTeam.ok) return unavailable("当前团队套餐尚未连接");
  const team = selectedTeam?.ok ? selectedTeam.team : undefined;
  const staticAuth = team
    ? null
    : codingPlanRequestAuthFor(providerId, {
        signingShapeGate: desktopBundleAtLeast(CLIENT_SIGNING_BUNDLE_FLOOR),
      });
  if (!staticAuth && !team && !oauthProjectTokenFamilyFor(providerId))
    return unavailable("当前套餐尚未连接");
  const authorization =
    staticAuth?.apiKey ??
    (
      await resolveOAuthProjectToken(family, {
        team,
        verifyCurrentTeam: () => readSelectedTeamContext(family),
      })
    ).token;
  const host = family === "zai" ? "https://api.z.ai" : "https://open.bigmodel.cn";
  const headers: Record<string, string> = { authorization };
  if (team) {
    headers["bigmodel-organization"] = team.organizationId;
    headers["bigmodel-project"] = team.projectId;
  }
  // A static key may belong to a different user than the desktop OAuth sign-in.
  const [limits, extras] = await Promise.all([
    readJson(host + MONITOR_PATH + (team ? "?type=2" : ""), headers),
    staticAuth ? undefined : accountExtras(providerId, team).catch(() => undefined),
  ]);
  const parsed = planEnvelope.safeParse(limits);
  if (
    !parsed.success ||
    parsed.data.success === false ||
    (parsed.data.code !== undefined && parsed.data.code !== 0 && parsed.data.code !== 200)
  ) {
    throw new Error("invalid_quota_response");
  }
  const windows = modelWindows(parsed.data.data.limits);
  if (extras?.mcp) windows.push(extras.mcp);
  if (!windows.length) return unavailable("当前套餐未返回额度窗口");
  return {
    state: "ready",
    label: parsed.data.data.level || (team ? "团队 Coding Plan" : "Coding Plan"),
    windows,
    ...(extras?.resetCount !== undefined && { resetCount: extras.resetCount }),
  };
}

async function startPlanQuota(providerId: string, modelId: string): Promise<QuotaSnapshot> {
  const selected = startPlanRequestAuthFor(providerId);
  const account = selected && readZcodeAccountAuth(selected.apiKey);
  if (!account) return unavailable("当前 Start Plan 尚未连接");
  const plan = parseStartPlanBalance(await fetchStartPlanBalance(account), modelId);
  if (plan.kind !== "success") return unavailable("当前 Start Plan 未返回可用额度");
  const windows = plan.windows.map((window) => ({
    label: window.model || modelId,
    remainingPercent: percent((window.remainingUnits / window.totalUnits) * FULL_PERCENT),
    ...(window.resetsAt !== undefined && { expiresAt: window.resetsAt }),
  }));
  return windows.length
    ? { state: "ready", label: plan.planName, windows }
    : unavailable("该模型没有可查询的 Start Plan 额度");
}

/** Read-only model-scoped ACP extension. Never send request credentials over ACP. */
export async function modelQuota(model: unknown): Promise<QuotaSnapshot> {
  if (typeof model !== "string") return unavailable("尚未选择模型");
  const ref = parseModelRefValue(model);
  if (!ref.providerId || !ref.modelId) return unavailable("无法确定模型的提供方");
  const providerId = accountProviderIdFor(ref.providerId);
  try {
    if (isCodingPlanProvider(providerId)) return await codingPlanQuota(providerId);
    if (/^account:(zai|bigmodel)-start-plan$/u.test(providerId))
      return await startPlanQuota(providerId, ref.modelId);
    return unavailable("当前模型提供方未提供可查询的 ZCode 套餐额度");
  } catch {
    return { state: "error", windows: [], message: "读取当前套餐额度失败，请重试" };
  }
}
