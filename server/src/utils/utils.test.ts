import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseUrlInput } from "./parseUrlInput.js";
import { resolveOutputDir } from "./resolveOutputDir.js";
import { sanitizeFolderName } from "./sanitizeFolderName.js";

const temporaryDirectories: string[] = [];

async function createTemporaryDirectory(): Promise<string> {
  const directory = path.join(process.cwd(), ".test-artifacts", randomUUID());
  await mkdir(directory, { recursive: true });
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  );
});

describe("sanitizeFolderName", () => {
  it.each([
    ["mugs images", "mugs-images"],
    ["../../etc", "etc"],
    ["a/b:c*d", "a-b-c-d"],
    ["CON", "CON-folder"]
  ])("sanitizes %j as %j", (input, expected) => {
    expect(sanitizeFolderName(input)).toBe(expected);
  });

  it("throws a clear error for a name with no valid characters", () => {
    expect(() => sanitizeFolderName("   ")).toThrow(
      "Folder name must contain at least one valid character."
    );
  });

  it("does not leave a Windows reserved device name with an extension", () => {
    expect(sanitizeFolderName("con.txt")).toBe("con.txt-folder");
  });

  it("removes trailing dots and spaces", () => {
    expect(sanitizeFolderName("photos.  ")).toBe("photos");
  });
});

describe("parseUrlInput", () => {
  it("parses lines, removes exact duplicates, and reports invalid URLs", () => {
    expect(
      parseUrlInput(
        "https://a.com/1.jpg\n\nhttps://a.com/1.jpg\nnot a url\nftp://x.com/a.png\nfile:///tmp/image.png"
      )
    ).toEqual({
      valid: ["https://a.com/1.jpg"],
      duplicatesRemoved: 1,
      invalid: ["not a url", "ftp://x.com/a.png", "file:///tmp/image.png"]
    });
  });

  it("accepts a JSON array of URLs", () => {
    expect(
      parseUrlInput('["https://a.com/1.jpg","https://b.com/2.png"]')
    ).toEqual({
      valid: ["https://a.com/1.jpg", "https://b.com/2.png"],
      duplicatesRemoved: 0,
      invalid: []
    });
  });

  it("trims candidates and ignores blank lines", () => {
    expect(parseUrlInput("  https://a.com/image  \n \n")).toEqual({
      valid: ["https://a.com/image"],
      duplicatesRemoved: 0,
      invalid: []
    });
  });

  it("rejects non-string entries in a JSON array", () => {
    expect(parseUrlInput('["https://a.com/image",42]')).toEqual({
      valid: ["https://a.com/image"],
      duplicatesRemoved: 0,
      invalid: ["42"]
    });
  });
});

describe("resolveOutputDir", () => {
  it("uses the sanitized folder name for a new output directory", async () => {
    const project = await createTemporaryDirectory();
    expect(await resolveOutputDir(project, "mugs images", "merge")).toBe(
      path.join(project, "mugs-images")
    );
  });

  it.each(["overwrite", "merge"] as const)(
    "keeps the existing directory for %s behavior",
    async (behavior) => {
      const project = await createTemporaryDirectory();
      await mkdir(path.join(project, "images"));
      expect(await resolveOutputDir(project, "images", behavior)).toBe(
        path.join(project, "images")
      );
    }
  );

  it("selects the first available numbered directory for new behavior", async () => {
    const project = await createTemporaryDirectory();
    await mkdir(path.join(project, "images"));
    await mkdir(path.join(project, "images-2"));
    expect(await resolveOutputDir(project, "images", "new")).toBe(
      path.join(project, "images-3")
    );
  });

  it("rejects an output-folder symlink that resolves outside the project", async () => {
    const project = await createTemporaryDirectory();
    const outside = await createTemporaryDirectory();
    await symlink(outside, path.join(project, "images"));
    await expect(resolveOutputDir(project, "images", "merge")).rejects.toThrow(
      "Output folder must stay inside the project folder."
    );
  });

  it("rejects a dangling output-folder symlink", async () => {
    const project = await createTemporaryDirectory();
    await symlink(path.join(project, "missing"), path.join(project, "images"));
    await expect(resolveOutputDir(project, "images", "merge")).rejects.toThrow();
  });

  it("rejects an existing output path that is a file", async () => {
    const project = await createTemporaryDirectory();
    await writeFile(path.join(project, "images"), "");
    await expect(resolveOutputDir(project, "images", "merge")).rejects.toThrow(
      "Output path exists and is not a directory."
    );
  });
});
