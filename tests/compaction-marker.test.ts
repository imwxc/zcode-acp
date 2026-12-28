/**
 * The timeline marker a compaction status line carries (`_meta.zcode.marker`):
 * derived from the verdict, so a client that draws the compaction as a row
 * says what the verdict line says — never "compressed" for a context that
 * stayed as large.
 */

import { describe, expect, it } from "vitest";

import { verdictMarker } from "../src/config/auto-compact.js";
import { messages } from "../src/i18n.js";

const m = () => messages();

describe("verdictMarker", () => {
  it("says running's opposites as the verdict line does", () => {
    expect(verdictMarker(m(), { kind: "timeout" }, "manual")).toEqual({
      type: "compact",
      status: "timeout",
      origin: "manual",
    });
    expect(verdictMarker(m(), { kind: "failed" }, "auto")).toEqual({
      type: "compact",
      status: "failed",
      origin: "auto",
    });
    // An unreadable occupancy is reported as done, without numbers.
    expect(verdictMarker(m(), { kind: "unknown" }, "auto")).toEqual({
      type: "compact",
      status: "completed",
      origin: "auto",
    });
  });

  it("carries the occupancy before and after a compaction that shrank the context", () => {
    expect(verdictMarker(m(), { kind: "shrunk", before: 190_000, after: 23_000 }, "auto", 150_000)).toEqual({
      type: "compact",
      status: "completed",
      origin: "auto",
      before: 190_000,
      after: 23_000,
    });
  });

  it("is noop when the context did not shrink, with the raise-the-threshold hint as the note", () => {
    const hint = m().autoCompactAboveThreshold((150_000).toLocaleString());
    const marker = verdictMarker(m(), { kind: "notShrunk", used: 160_000 }, "auto", 150_000);
    expect(marker).toEqual({
      type: "compact",
      status: "noop",
      origin: "auto",
      after: 160_000,
      note: hint,
    });
    // Still at or above the trigger line after a real compaction: completed, and the hint.
    expect(verdictMarker(m(), { kind: "shrunk", before: 190_000, after: 151_000 }, "auto", 150_000)).toMatchObject({
      status: "completed",
      note: hint,
    });
  });

  it("leaves the hint out where the line has none: no threshold given (a manual /compact never gives one)", () => {
    expect(verdictMarker(m(), { kind: "notShrunk", used: 160_000 }, "manual")).toEqual({
      type: "compact",
      status: "noop",
      origin: "manual",
      after: 160_000,
    });
    expect(verdictMarker(m(), { kind: "notShrunk", used: 160_000 }, "auto")).toEqual({
      type: "compact",
      status: "noop",
      origin: "auto",
      after: 160_000,
    });
  });
});
