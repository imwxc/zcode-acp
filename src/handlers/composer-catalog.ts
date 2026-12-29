/**
 * What a client offers in its `/` and `@` menus (non-standard): the skills and plugins from the
 * backend's own catalogs — the desktop app reads the same two RPCs — and the agents a session can
 * run: the built-ins, the user's `~/.zcode/agents/*.md`, and the ones enabled plugins declare.
 *
 * `available_commands_update` cannot serve this: its skills are a startup-time file scan spelled
 * `$name` (for editors that group by prefix), and it carries neither agents nor plugins.
 */

import type { ZcodeAcpServer } from "../server.js";
import { listAgents } from "../settings/agents-config.js";
import { warn } from "../utils.js";

export interface CatalogSkill {
  name: string;
  description: string;
  scope: "user" | "workspace" | "plugin";
  /** SKILL.md 的路径：引用里写成 `[$名字](./路径)`。 */
  path: string;
  pluginName?: string;
}

export interface CatalogPlugin {
  /** `name@marketplace` — what a plugin reference is written with. */
  pluginId: string;
  name: string;
  displayName: string;
  description: string;
  enabled: boolean;
  category?: string;
  skillNames: string[];
  subagentNames: string[];
  mcpServerNames: string[];
}

export interface CatalogAgent {
  name: string;
  description: string;
  enabled: boolean;
  source: "builtin" | "user" | "plugin";
  pluginName?: string;
}

export interface ComposerCatalog {
  skills: CatalogSkill[];
  plugins: CatalogPlugin[];
  agents: CatalogAgent[];
}

/** Each catalog RPC gets this long; a slower backend leaves that section empty. */
const CATALOG_RPC_TIMEOUT_MS = 8_000;

/** The backend's rows, as far as this module reads them. */
interface SkillCatalogReply {
  skills: Array<{
    name: string;
    description: string;
    scope: "user" | "workspace" | "plugin";
    path: string;
    pluginName?: string;
  }>;
}
interface PluginCatalogReply {
  plugins: Array<{
    pluginId: string;
    name: string;
    displayName?: string;
    description?: string;
    enabled: boolean;
    category?: string;
    skillQualifiedNames: string[];
    subagentNames: string[];
    mcpServerNames: string[];
  }>;
}
interface PluginListReply {
  plugins: Array<{
    name: string;
    enabled: boolean;
    components: Array<{ kind: string; items: Array<{ name: string; description?: string }> }>;
  }>;
}

export async function composerCatalog(
  server: ZcodeAcpServer,
  acpSid: string,
): Promise<ComposerCatalog> {
  const backend = await server.ensureBackend();
  const cwd = server.sessionCwds.get(acpSid) ?? server.projectCwd();
  const params = { workspace: { workspacePath: cwd, workspaceKey: cwd } };
  const call = async (method: string): Promise<unknown> => {
    const reply = await backend.request(server.nextId(), method, params, CATALOG_RPC_TIMEOUT_MS);
    if (reply.error) {
      warn(`composer catalog: ${method} failed (${reply.error.message ?? "error"})`);
      return null;
    }
    return reply.result;
  };
  const [skillCatalog, pluginCatalog, pluginList, userAgents] = await Promise.all([
    call("skills/referenceCatalog") as Promise<SkillCatalogReply | null>,
    call("plugins/referenceCatalogWithCategory") as Promise<PluginCatalogReply | null>,
    call("plugins/list") as Promise<PluginListReply | null>,
    listAgents(),
  ]);

  const skills = (skillCatalog?.skills ?? []).map((skill): CatalogSkill => ({
    name: skill.name,
    description: skill.description,
    scope: skill.scope,
    path: skill.path,
    ...(skill.pluginName ? { pluginName: skill.pluginName } : {}),
  }));
  const plugins = (pluginCatalog?.plugins ?? []).map((plugin): CatalogPlugin => ({
    pluginId: plugin.pluginId,
    name: plugin.name,
    displayName: plugin.displayName || plugin.name,
    description: plugin.description ?? "",
    enabled: plugin.enabled,
    ...(plugin.category ? { category: plugin.category } : {}),
    skillNames: plugin.skillQualifiedNames,
    subagentNames: plugin.subagentNames,
    mcpServerNames: plugin.mcpServerNames,
  }));
  const pluginAgents = (pluginList?.plugins ?? [])
    .filter((plugin) => plugin.enabled)
    .flatMap((plugin) =>
      plugin.components
        .filter((component) => component.kind === "agent")
        .flatMap((component) =>
          component.items.map((item): CatalogAgent => ({
            name: item.name,
            description: item.description ?? "",
            enabled: true,
            source: "plugin",
            pluginName: plugin.name,
          })),
        ),
    );
  const agents: CatalogAgent[] = [
    ...userAgents.map((agent): CatalogAgent => ({
      name: agent.name,
      description: agent.frontmatter.description,
      enabled: agent.enabled,
      source: agent.readOnly ? "builtin" : "user",
    })),
    ...pluginAgents,
  ];
  return { skills, plugins, agents };
}
