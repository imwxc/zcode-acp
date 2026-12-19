import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { standaloneComputerUseEnv } from "../src/backend/computer-use.js";
import { computerUseEnabled } from "../src/config/user-config.js";

let root = "";
const appBundle = () => path.join(root, "ZCode.app");
const bundledAddon = () =>
  path.join(
    appBundle(),
    "Contents",
    "Resources",
    "cua-helper",
    "ZCode Computer Use.app",
    "Contents",
    "Resources",
    "ax_native.node",
  );
const writeConfig = (body: string): NodeJS.ProcessEnv => {
  const base = path.join(root, "config");
  mkdirSync(path.join(base, "zcode-acp"), { recursive: true });
  writeFileSync(path.join(base, "zcode-acp", "config.json"), body, "utf8");
  return { XDG_CONFIG_HOME: base };
};

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "zcode-acp-cua-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("standaloneComputerUseEnv", () => {
  it("hands over the in-process broker pair with a fresh plugin authority", () => {
    const env = standaloneComputerUseEnv({ HOME: root, ZCODE_APP_PATH: path.join(root, "nowhere") });
    expect(env.ZCODE_CUA_PERMISSION_BROKER_SOCKET).toBe("in-process");
    expect(env.ZCODE_CUA_PLUGIN_AUTHORITY).toMatch(/^[0-9a-f]{32}$/);
    expect(env.ZCODE_CUA_HELPER_ADDON).toBeUndefined();
  });

  it("names the addon the app bundle ships, when the bundle has it", () => {
    mkdirSync(path.dirname(bundledAddon()), { recursive: true });
    writeFileSync(bundledAddon(), "");
    const env = standaloneComputerUseEnv({ HOME: root, ZCODE_APP_PATH: appBundle() });
    expect(env.ZCODE_CUA_HELPER_ADDON).toBe(bundledAddon());
  });

  it("mints a different authority per spawn", () => {
    const first = standaloneComputerUseEnv({ HOME: root });
    const second = standaloneComputerUseEnv({ HOME: root });
    expect(first.ZCODE_CUA_PLUGIN_AUTHORITY).not.toBe(second.ZCODE_CUA_PLUGIN_AUTHORITY);
  });
});

describe("computerUseEnabled", () => {
  it("is off unless asked for", () => {
    expect(computerUseEnabled({ HOME: root })).toBe(false);
  });

  it("reads computerUse.enabled from the user config", () => {
    expect(computerUseEnabled(writeConfig('{"computerUse":{"enabled":true}}'))).toBe(true);
  });

  it("falls back to ZCODE_ACP_COMPUTER_USE and lets the file win over it", () => {
    expect(computerUseEnabled({ HOME: root, ZCODE_ACP_COMPUTER_USE: "1" })).toBe(true);
    expect(
      computerUseEnabled({
        ...writeConfig('{"computerUse":{"enabled":false}}'),
        ZCODE_ACP_COMPUTER_USE: "1",
      }),
    ).toBe(false);
  });
});
