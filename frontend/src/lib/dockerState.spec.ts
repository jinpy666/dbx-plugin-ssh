import { describe, expect, it } from "vitest";
import { dockerStateClass } from "./dockerState";

describe("dockerStateClass", () => {
  it("maps known states to their colour class", () => {
    for (const state of ["running", "exited", "paused", "created", "restarting", "dead", "removing"]) {
      expect(dockerStateClass(state)).toBe(`docker-state-${state}`);
    }
  });

  it("falls back to the neutral class for unknown states", () => {
    expect(dockerStateClass("orphaned")).toBe("docker-state-unknown");
    expect(dockerStateClass("")).toBe("docker-state-unknown");
  });
});
