/**
 * Env that turns Computer Use on for a protocol-driven backend.
 *
 * The CLI mints its standalone broker only when it runs interactively. Driven
 * over the protocol, as by this bridge, it expects the client to supply a
 * broker and otherwise leaves Computer Use unavailable for the node_repl host
 * ("Computer Use is unavailable for this node_repl session"). The pair below
 * is the one the CLI would have minted: an in-process broker inside the host,
 * which then runs the actions under the host's own process. The host looks its
 * native addon up relative to its executable — plain `node` here — so the
 * addon shipped in the app bundle is named explicitly.
 */

import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

import { appBundlePath } from "../settings/app-update.js";

/** The CLI's own spelling of its in-process broker (`ZCODE_CUA_IN_PROCESS_BROKER_SOCKET`). */
const STANDALONE_BROKER_SOCKET = "in-process";

/** Where the macOS app bundle keeps the Computer Use addon, relative to the bundle. */
const BUNDLED_ADDON_PATH = path.join(
  "Contents",
  "Resources",
  "cua-helper",
  "ZCode Computer Use.app",
  "Contents",
  "Resources",
  "ax_native.node",
);

function bundledAddonPath(env: NodeJS.ProcessEnv): string | undefined {
  const bundle = appBundlePath(env);
  if (!bundle) return undefined;
  const addon = path.join(bundle, BUNDLED_ADDON_PATH);
  return existsSync(addon) ? addon : undefined;
}

/** The standalone broker pair for the backend's env, plus the addon path when the app bundle has it. */
export function standaloneComputerUseEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    ZCODE_CUA_PERMISSION_BROKER_SOCKET: STANDALONE_BROKER_SOCKET,
    ZCODE_CUA_PLUGIN_AUTHORITY: randomUUID().replaceAll("-", ""),
  };
  const addon = bundledAddonPath(env);
  if (addon) out.ZCODE_CUA_HELPER_ADDON = addon;
  return out;
}
