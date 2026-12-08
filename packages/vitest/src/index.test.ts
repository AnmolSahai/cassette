import { describe, expect, it } from "vitest";

import { cassette } from "./index.js";

describe("cassette-vitest", () => {
  it("is a stub until the replay adapter phase", () => {
    expect(() => cassette({ cassetteDir: "cassettes", mode: "replay-strict" })).toThrow(
      /cassette-vitest is not implemented/,
    );
  });
});
