import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as account from "../src/config/account-provider.js";
import * as pat from "../src/config/project-token.js";
import * as reset from "../src/settings/coding-plan.js";
import * as start from "../src/quota/startplan.js";
import { modelQuota } from "../src/handlers/model-quota.js";

const personal = "account:bigmodel-individual-coding-plan";
const team = "account:zai-team-coding-plan";
const expires = 4_000_000_000_000;
const limits = { code: 200, data: { level: "Pro", limits: [
  { type: "TIME_LIMIT", unit: 5, number: 1, percentage: 0 },
  { type: "CREDIT_LIMIT", unit: 3, number: 5, percentage: 22.5, nextResetTime: expires },
  { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 100 },
  { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: null },
] } };

describe("model-scoped read-only quota", () => {
  const requests: { path: string; headers: Headers }[] = [];
  const fetchJson = vi.fn<typeof fetch>();
  beforeEach(() => {
    requests.length = 0;
    fetchJson.mockReset().mockImplementation(async (input, init) => {
      expect(init?.method).toBe("GET");
      const url = new URL(String(input));
      requests.push({ path: url.pathname, headers: new Headers(init?.headers) });
      if (url.pathname.endsWith("/quota/limit")) return Response.json(limits);
      if (url.pathname.endsWith("/reset/status")) return Response.json({ code: 0, data: {
        available_five_hour_resets: [{ expire_at: 1 }, { expire_at: expires }],
        available_week_resets: [{ expire_at: expires }],
      } });
      if (url.pathname === "/api/v1/mcp/usage") return Response.json({ code: 0, data: {
        total_usage: { limit: 200, remaining: 93 }, next_refresh_at: expires / 1000,
      } });
      throw new Error("unexpected request");
    });
    vi.stubGlobal("fetch", fetchJson);
    vi.spyOn(account, "resolveTeamRequestContext").mockReturnValue(null);
    vi.spyOn(account, "codingPlanRequestAuthFor").mockReturnValue(null);
    vi.spyOn(account, "oauthProjectTokenFamilyFor").mockReturnValue("bigmodel");
    vi.spyOn(pat, "resolveOAuthProjectToken").mockResolvedValue({ token: "selected-pat", apiKeyId: "key", accountScope: "personal" });
    vi.spyOn(reset, "resolveResetAuthorization").mockResolvedValue({
      zcodeAuthorization: "Bearer zcode-fixture", codingPlanAuthorization: "oauth-fixture",
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("does not resolve plan auth or query an account for a DeepSeek BYOK or bare model", async () => {
    expect((await modelQuota("deepseek\\deepseek-flash")).state).toBe("unavailable");
    expect((await modelQuota("GLM-5.4")).state).toBe("unavailable");
    expect(account.codingPlanRequestAuthFor).not.toHaveBeenCalled();
    expect(fetchJson).not.toHaveBeenCalled();
  });

  it("keeps model-provider windows, real deadlines, remaining percentages and unexpired cards", async () => {
    const quota = await modelQuota(personal + "\\GLM-5.4");
    expect(quota).toEqual({ state: "ready", label: "Pro", resetCount: 2, windows: [
      { label: "5 小时额度", remainingPercent: 77.5, resetsAt: expires },
      { label: "每周额度", remainingPercent: 0 },
      { label: "每月工具调用", remainingPercent: 100 },
      { label: "官方 MCP", remainingPercent: 46.5, resetsAt: expires },
    ] });
    expect(fetchJson).toHaveBeenCalledTimes(3);
    expect(requests.find(r => r.path.endsWith("/limit"))?.headers.get("authorization")).toBe("selected-pat");
    expect(requests.find(r => r.path.endsWith("/status"))?.headers.get("Bigmodel-Target-Type")).toBe("PERSONAL");
  });

  it("does not attach another login's reset cards or MCP grant to a manually keyed plan", async () => {
    vi.mocked(account.codingPlanRequestAuthFor).mockReturnValue({ apiKey: "manual-key" });
    const quota = await modelQuota(personal + "/GLM-5.4");
    expect(quota.windows).toHaveLength(3);
    expect(quota.resetCount).toBeUndefined();
    expect(reset.resolveResetAuthorization).not.toHaveBeenCalled();
    expect(fetchJson).toHaveBeenCalledTimes(1);
  });

  it("targets the selected team including the monitor query and reset scope", async () => {
    vi.mocked(account.resolveTeamRequestContext).mockReturnValue({
      ok: true, family: "zai", team: { family: "zai", organizationId: "org", projectId: "proj" },
    });
    expect((await modelQuota(team + "\\glm")).state).toBe("ready");
    expect(fetchJson.mock.calls.some(([url]) => String(url) === "https://api.z.ai/api/monitor/usage/quota/limit?type=2")).toBe(true);
    for (const path of ["/limit", "/status"]) {
      const headers = requests.find(r => r.path.endsWith(path))!.headers;
      expect(headers.get("Bigmodel-Organization")).toBe("org");
      expect(headers.get("Bigmodel-Project")).toBe("proj");
    }
    expect(requests.find(r => r.path.endsWith("/status"))!.headers.get("Bigmodel-Target-Type")).toBe("TEAM");
    vi.mocked(account.resolveTeamRequestContext).mockReturnValue({ ok: false, family: "zai", reason: "team_scope_missing" });
    expect((await modelQuota(team + "\\glm")).state).toBe("unavailable");
    expect(fetchJson).toHaveBeenCalledTimes(3);
  });

  it("keeps valid plan windows when the two auxiliary account requests fail", async () => {
    fetchJson.mockImplementation(async url => String(url).includes("/quota/limit") ? Response.json(limits) : Response.error());
    const quota = await modelQuota(personal + "\\glm");
    expect(quota.windows).toHaveLength(3);
    expect(quota.resetCount).toBeUndefined();
  });

  it("matches the Start Plan model grant, queries with its selected JWT and represents expiry", async () => {
    vi.spyOn(account, "startPlanRequestAuthFor").mockReturnValue({ apiKey: "selected-start" });
    vi.spyOn(start, "readZcodeAccountAuth").mockImplementation(jwt => jwt ? { jwt, deviceMid: "device" } : null);
    fetchJson.mockImplementation(async (_, init) => {
      expect(init?.method).toBe("GET");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer selected-start");
      return Response.json({ code: 0, data: {
        plans: [{ name: "ZCODE START", plan_id: "zcode-start", user_plan_id: "mine", status: "active" }],
        balances: [...["GLM-5", "Another"].map(id => ({
          user_plan_id: "mine", capabilities: ["model:" + id], total_units: 1000, remaining_units: 200,
          expires_at: expires / 1000, show_name: id,
        })), {
          user_plan_id: "expired-subscription", plan_id: "zcode-start", capabilities: ["model:GLM-5"],
          total_units: 1000, used_units: 100,
        }, {
          user_plan_id: "mine", capabilities: ["model:GLM-5"], total_units: 1000,
        }],
      } });
    });
    expect(await modelQuota("account:zai-start-plan\\glm-5")).toEqual({
      state: "ready", label: "ZCODE START", windows: [{ label: "GLM-5", expiresAt: expires, remainingPercent: 20 }],
    });
  });
});
