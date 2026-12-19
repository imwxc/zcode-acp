import { describe, expect, it } from "vitest";

import { buildConfigOptions } from "../src/config/options.js";
import { ZcodeAcpServer } from "../src/server.js";

type ModeState = { base: string | null; planEnabled: boolean | null } | undefined;

async function modeStateOf(resolution: {
  effective: string;
  base: string;
  plan?: boolean;
}): Promise<ModeState> {
  const server = new ZcodeAcpServer();
  // readAttempted keeps the options build from paying a backend read.
  const options = await buildConfigOptions(server, "sess_mode_meta", undefined, {
    resolution: { ...resolution, readAttempted: true },
  });
  const mode = options.find((option) => option.category === "mode");
  return (mode as { _meta?: { zcode?: { modeState?: ModeState } } })?._meta?.zcode?.modeState;
}

describe("mode configOption _meta.zcode.modeState", () => {
  it("names the base mode under a confirmed Plan switch", async () => {
    expect(await modeStateOf({ effective: "plan", base: "build", plan: true })).toEqual({
      base: "build",
      planEnabled: true,
    });
  });

  it("reports a confirmed-off Plan switch next to its base mode", async () => {
    expect(await modeStateOf({ effective: "guarded", base: "guarded", plan: false })).toEqual({
      base: "guarded",
      planEnabled: false,
    });
  });

  // Unknown is the normal state after a cold recovery: the base is advertised,
  // the Plan half stays null rather than guessing.
  it("leaves the Plan half null when the runtime never confirmed it", async () => {
    expect(await modeStateOf({ effective: "edit", base: "edit" })).toEqual({
      base: "edit",
      planEnabled: null,
    });
  });
});
