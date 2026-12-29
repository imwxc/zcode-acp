import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { composerCatalog } from "../src/handlers/composer-catalog.js";
import type { ZcodeBackend } from "../src/backend/client.js";
import { ZcodeAcpServer } from "../src/server.js";

const SKILL_CATALOG = {
  authority: "workspace",
  skills: [
    {
      id: "glm:user:/home/me/.zcode/skills/a2a-chat/SKILL.md",
      name: "a2a-chat",
      description: "Open a live ACP chat",
      path: "/home/me/.zcode/skills/a2a-chat/SKILL.md",
      scope: "user",
      enabled: true,
    },
    {
      id: "glm:plugin:/cache/github/1.0.0/skills/commit/SKILL.md",
      name: "github:commit",
      description: "Commit",
      path: "/cache/github/1.0.0/skills/commit/SKILL.md",
      scope: "plugin",
      enabled: true,
      pluginName: "github",
    },
  ],
};
const PLUGIN_CATALOG = {
  authority: "workspace",
  plugins: [
    {
      pluginId: "github@claude-plugins-official",
      name: "github",
      displayName: "GitHub",
      description: "Repo tools",
      enabled: true,
      category: "developer-tools",
      skillQualifiedNames: ["github:commit"],
      subagentNames: [],
      mcpServerNames: [],
    },
    {
      pluginId: "video-agent-kit@zcode-plugins-official",
      name: "video-agent-kit",
      description: "Video agents",
      enabled: false,
      category: "productivity",
      skillQualifiedNames: [],
      subagentNames: ["video-agent-kit:clip"],
      mcpServerNames: ["video"],
    },
  ],
};
const PLUGIN_LIST = {
  plugins: [
    {
      name: "github",
      enabled: true,
      components: [{ kind: "skill", items: [{ name: "commit", description: "Commit" }] }],
    },
    {
      name: "video-agent-kit",
      enabled: false,
      components: [{ kind: "agent", items: [{ name: "clip", description: "Cut clips" }] }],
    },
    {
      name: "zcode-superagent",
      enabled: true,
      components: [
        { kind: "agent", items: [{ name: "reviewer", description: "Cross review" }] },
        { kind: "mcp", items: [] },
      ],
    },
  ],
};

function fakeBackend(failing: string[] = []): { backend: ZcodeBackend; workspaces: unknown[] } {
  const workspaces: unknown[] = [];
  const replies: Record<string, unknown> = {
    "skills/referenceCatalog": SKILL_CATALOG,
    "plugins/referenceCatalogWithCategory": PLUGIN_CATALOG,
    "plugins/list": PLUGIN_LIST,
  };
  const backend = {
    request: async (_id: number, method: string, params: { workspace?: unknown }) => {
      if (params.workspace) {
        workspaces.push(params.workspace);
      }
      return failing.includes(method)
        ? { error: { code: -32601, message: "Method not found" } }
        : { result: replies[method] };
    },
  } as unknown as ZcodeBackend;
  return { backend, workspaces };
}

describe("the composer catalog", () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(async () => {
    previousHome = process.env.ZCODE_HOME;
    home = await mkdtemp(path.join(os.tmpdir(), "zcode-composer-catalog-"));
    process.env.ZCODE_HOME = home;
    const agents = path.join(home, "agents");
    await mkdir(agents, { recursive: true });
    await writeFile(
      path.join(agents, "flash-coder.md"),
      "---\nname: flash-coder\ndescription: Write small modules\n---\nYou write code.\n",
    );
    await writeFile(
      path.join(agents, "mf-coder.md"),
      "---\nname: mf-coder\ndescription: Fallback coder\n---\nYou write code.\n",
    );
    await mkdir(path.join(home, "v2"), { recursive: true });
    await writeFile(
      path.join(home, "v2", "agents-state.json"),
      JSON.stringify({ disabledAgentIds: ["user:mf-coder"] }),
    );
  });

  afterEach(async () => {
    if (previousHome === undefined) {
      delete process.env.ZCODE_HOME;
    } else {
      process.env.ZCODE_HOME = previousHome;
    }
    await rm(home, { recursive: true, force: true });
  });

  it("lists the backend's skills and plugins, and the agents from the state file and enabled plugins", async () => {
    const { backend, workspaces } = fakeBackend();
    const server = new ZcodeAcpServer();
    server.backend = backend;
    server.sessionCwds.set("sess_a", "/work/repo");

    const catalog = await composerCatalog(server, "sess_a");

    // 三次都在会话自己的工作区里问。
    expect(workspaces).toEqual(
      Array(3).fill({ workspacePath: "/work/repo", workspaceKey: "/work/repo" }),
    );
    expect(catalog.skills).toEqual([
      {
        name: "a2a-chat",
        description: "Open a live ACP chat",
        scope: "user",
        path: "/home/me/.zcode/skills/a2a-chat/SKILL.md",
      },
      {
        name: "github:commit",
        description: "Commit",
        scope: "plugin",
        path: "/cache/github/1.0.0/skills/commit/SKILL.md",
        pluginName: "github",
      },
    ]);
    expect(catalog.plugins).toEqual([
      {
        pluginId: "github@claude-plugins-official",
        name: "github",
        displayName: "GitHub",
        description: "Repo tools",
        enabled: true,
        category: "developer-tools",
        skillNames: ["github:commit"],
        subagentNames: [],
        mcpServerNames: [],
      },
      // 没给 displayName 的用名字；没启用的照列（带 enabled），由客户端决定显示不显示。
      {
        pluginId: "video-agent-kit@zcode-plugins-official",
        name: "video-agent-kit",
        displayName: "video-agent-kit",
        description: "Video agents",
        enabled: false,
        category: "productivity",
        skillNames: [],
        subagentNames: ["video-agent-kit:clip"],
        mcpServerNames: ["video"],
      },
    ]);
    expect(catalog.agents).toEqual([
      { name: "general-purpose", description: "", enabled: true, source: "builtin" },
      { name: "Explore", description: "", enabled: true, source: "builtin" },
      { name: "flash-coder", description: "Write small modules", enabled: true, source: "user" },
      { name: "mf-coder", description: "Fallback coder", enabled: false, source: "user" },
      // 插件声明的 agent 只收已启用插件的。
      {
        name: "reviewer",
        description: "Cross review",
        enabled: true,
        source: "plugin",
        pluginName: "zcode-superagent",
      },
    ]);
  });

  it("leaves a section empty when its backend call fails, and keeps the others", async () => {
    const { backend } = fakeBackend(["skills/referenceCatalog", "plugins/list"]);
    const server = new ZcodeAcpServer();
    server.backend = backend;

    const catalog = await composerCatalog(server, "sess_a");

    expect(catalog.skills).toEqual([]);
    expect(catalog.plugins.map((plugin) => plugin.name)).toEqual(["github", "video-agent-kit"]);
    expect(catalog.agents.map((agent) => agent.name)).toEqual([
      "general-purpose",
      "Explore",
      "flash-coder",
      "mf-coder",
    ]);
  });
});
