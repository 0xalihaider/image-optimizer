import { describe, expect, it } from "vitest";
import { DestinationSchema, JobSettingsSchema } from "./index.js";

const baseSettings = {
  format: "webp",
  fit: "inside",
  allowUpscale: false,
  background: "#ffffff",
  filenamePattern: "original"
};

describe("destination settings", () => {
  it.each([
    [{
      mode: "subfolder",
      projectFolder: "/work",
      outputFolderName: "images",
      existing: "newNumbered"
    }],
    [{
      mode: "direct",
      projectFolder: "/work",
      existing: "skip",
      writeReport: false
    }],
    [{ mode: "download" }]
  ])("accepts a strict destination variant %j", (destination) => {
    expect(DestinationSchema.parse(destination)).toEqual(destination);
  });

  it("rejects unknown destination fields and unsupported variants", () => {
    expect(DestinationSchema.safeParse({
      mode: "direct",
      projectFolder: "/work",
      existing: "skip",
      writeReport: false,
      path: "/outside"
    }).success).toBe(false);
    expect(DestinationSchema.safeParse({ mode: "unknown" }).success).toBe(false);
  });

  it("normalizes the legacy folder behavior into a subfolder destination", () => {
    expect(JobSettingsSchema.parse({
      ...baseSettings,
      existingFolderBehavior: "new"
    }).destination).toEqual({
      mode: "subfolder",
      existing: "newNumbered"
    });
  });
});
