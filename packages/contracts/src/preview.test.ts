import { Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { PreviewAutomationHost, PreviewAutomationScrollInput } from "./previewAutomation.ts";

const decodeAutomationHost = Schema.decodeUnknownSync(PreviewAutomationHost);
const decodeAutomationScroll = Schema.decodeUnknownSync(PreviewAutomationScrollInput);

describe("PreviewAutomationScrollInput", () => {
  it("accepts a coordinate target and rejects ambiguous targets", () => {
    expect(decodeAutomationScroll({ deltaY: 400, x: 120, y: 240 })).toMatchObject({
      deltaY: 400,
      x: 120,
      y: 240,
    });
    expect(() => decodeAutomationScroll({ deltaY: 400, x: 120 })).toThrow();
    expect(() =>
      decodeAutomationScroll({ deltaY: 400, x: 120, y: 240, locator: "role=list" }),
    ).toThrow();
  });
});

describe("PreviewAutomationHost", () => {
  it("accepts legacy hosts and current operation advertisements", () => {
    expect(decodeAutomationHost({ clientId: "legacy", environmentId: "environment-1" })).toEqual({
      clientId: "legacy",
      environmentId: "environment-1",
    });
    expect(
      decodeAutomationHost({
        clientId: "current",
        environmentId: "environment-1",
        supportedOperations: ["status", "resize"],
        supportedFeatures: ["coordinateScrollWheel"],
      }).supportedOperations,
    ).toEqual(["status", "resize"]);
    expect(
      decodeAutomationHost({
        clientId: "current",
        environmentId: "environment-1",
        supportedOperations: ["scroll"],
        supportedFeatures: ["coordinateScrollWheel"],
      }).supportedFeatures,
    ).toEqual(["coordinateScrollWheel"]);
    expect(() =>
      decodeAutomationHost({
        clientId: "unsupported-feature",
        environmentId: "environment-1",
        supportedOperations: ["scroll"],
        supportedFeatures: ["coordinateDomScroll"],
      }),
    ).toThrow();
  });
});
