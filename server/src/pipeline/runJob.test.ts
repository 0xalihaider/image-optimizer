import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobSettings } from "@image-optimizer/shared";
import {
  DOWNLOAD_OUTPUT_ROOT,
  getDownloadGroupDirectory,
  JobStore,
  registerReportSeedItems,
  type RunJobDependencies
} from "./runJob.js";
import { processImage } from "./process.js";
import { writeImage } from "./write.js";

const temporaryDirectories: string[] = [];

async function createTemporaryDirectory(): Promise<string> {
  const directory = path.join(process.cwd(), ".test-artifacts", randomUUID());
  await mkdir(directory, { recursive: true });
  temporaryDirectories.push(directory);
  return directory;
}

function settings(): JobSettings {
  return {
    format: "webp",
    fit: "inside",
    quality: 80,
    allowUpscale: false,
    background: "#ffffff",
    filenamePattern: "original",
    destination: { mode: "subfolder", existing: "merge" }
  };
}

async function fixtureImage(): Promise<Buffer> {
  return sharp({
    create: {
      width: 8,
      height: 6,
      channels: 3,
      background: "#3478a0"
    }
  }).png().toBuffer();
}

function dependencies(
  outputDirectory: string,
  download: RunJobDependencies["download"]
): RunJobDependencies {
  return {
    download,
    process: processImage,
    write: writeImage,
    resolveOutputDir: async () => outputDirectory
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  );
});

describe("JobStore", () => {
  it("uses the app-owned image-tool directory under the OS temp root", () => {
    expect(DOWNLOAD_OUTPUT_ROOT).toBe(path.resolve(path.join(tmpdir(), "image-tool")));
  });

  it("runs all items and writes a summary report", async () => {
    const outputDirectory = await createTemporaryDirectory();
    const image = await fixtureImage();
    const store = new JobStore();
    const job = store.createJob({
      settings: settings(),
      projectFolder: outputDirectory,
      outputFolderName: "output",
      items: ["1", "2", "3"].map((id) => ({
        id,
        source: { type: "url" as const, url: `https://example.test/${id}.png` }
      }))
    });
    const events: unknown[] = [];
    job.events.on("event", (event) => events.push(event));

    await store.startJob(
      job.id,
      dependencies(path.join(outputDirectory, "output"), async () => image)
    );

    expect(job.status).toBe("completed");
    expect(job.items.map((item) => item.status)).toEqual(["done", "done", "done"]);
    expect(events).toContainEqual(expect.objectContaining({
      type: "summary",
      succeeded: 3,
      failed: 0,
      skipped: 0
    }));

    const report = JSON.parse(
      await readFile(path.join(outputDirectory, "output", "report.json"), "utf8")
    ) as { items: Array<{ status: string; warnings: string[] }> };
    expect(report.items).toHaveLength(3);
    expect(report.items.every((item) => item.status === "done")).toBe(true);
  });

  it("continues after item failures and retries only failed items", async () => {
    const outputDirectory = await createTemporaryDirectory();
    const image = await fixtureImage();
    const store = new JobStore();
    const job = store.createJob({
      settings: settings(),
      projectFolder: outputDirectory,
      outputFolderName: "output",
      items: ["1", "2", "3"].map((id) => ({
        id,
        source: { type: "url" as const, url: `https://example.test/${id}.png` }
      }))
    });
    const attempts = new Map<string, number>();
    const download = vi.fn(async (url: string) => {
      const id = url.split("/").at(-1)?.split(".")[0] ?? "";
      const count = (attempts.get(id) ?? 0) + 1;
      attempts.set(id, count);
      if (id === "2" && count === 1) {
        throw new Error("HTTP 404: image not found");
      }
      return image;
    }) as RunJobDependencies["download"];
    const deps = dependencies(path.join(outputDirectory, "output"), download);

    await store.startJob(job.id, deps);
    expect(job.items.map((item) => item.status)).toEqual(["done", "failed", "done"]);

    await store.retryFailed(job.id, deps);
    expect(job.items.map((item) => item.status)).toEqual(["done", "done", "done"]);
    expect(attempts.get("1")).toBe(1);
    expect(attempts.get("2")).toBe(2);
    expect(attempts.get("3")).toBe(1);
  });

  it("reports an output write failure per item and continues the batch", async () => {
    const outputDirectory = await createTemporaryDirectory();
    const image = await fixtureImage();
    const store = new JobStore();
    const job = store.createJob({
      settings: settings(),
      projectFolder: outputDirectory,
      outputFolderName: "output",
      items: ["1", "2"].map((id) => ({
        id,
        source: { type: "url" as const, url: `https://example.test/${id}.png` }
      }))
    });
    const deps = dependencies(path.join(outputDirectory, "output"), async () => image);
    deps.write = async (...args) => {
      if (String(args[1]).endsWith("/1.png")) {
        throw Object.assign(new Error("No space left on device"), { code: "ENOSPC" });
      }
      return writeImage(...args);
    };

    await store.startJob(job.id, deps);

    expect(job.items.map((item) => item.status)).toEqual(["failed", "done"]);
    expect(job.items[0]?.error).toBe("No space left on device");
  });

  it("cancels active downloads and marks unstarted work skipped", async () => {
    const outputDirectory = await createTemporaryDirectory();
    const store = new JobStore();
    const job = store.createJob({
      settings: settings(),
      projectFolder: outputDirectory,
      outputFolderName: "output",
      items: ["1", "2", "3", "4", "5"].map((id) => ({
        id,
        source: { type: "url" as const, url: `https://example.test/${id}.png` }
      }))
    });

    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const download: RunJobDependencies["download"] = (_url, { signal }) =>
      new Promise<Buffer>((_resolve, reject) => {
        markStarted();
        signal.addEventListener(
          "abort",
          () => reject(signal.reason),
          { once: true }
        );
      });
    const completion = store.startJob(
      job.id,
      dependencies(path.join(outputDirectory, "output"), download)
    );

    await started;
    store.cancelJob(job.id);
    await completion;

    expect(job.status).toBe("cancelled");
    expect(job.items.every((item) => item.status === "skipped")).toBe(true);
    await expect(
      readFile(path.join(outputDirectory, "output", "report.json"), "utf8")
    ).resolves.toContain('"status": "cancelled"');
  });

  it("keeps an item already written when cancellation stops the rest", async () => {
    const outputDirectory = await createTemporaryDirectory();
    const image = await fixtureImage();
    const store = new JobStore();
    const job = store.createJob({
      settings: settings(),
      projectFolder: outputDirectory,
      outputFolderName: "output",
      items: ["1", "2", "3"].map((id) => ({
        id,
        source: { type: "url" as const, url: `https://example.test/${id}.png` }
      }))
    });
    let markSlowStarted!: () => void;
    let markFirstDone!: () => void;
    const slowStarted = new Promise<void>((resolve) => {
      markSlowStarted = resolve;
    });
    const firstDone = new Promise<void>((resolve) => {
      markFirstDone = resolve;
    });
    job.events.on("event", (event) => {
      if (event.type === "item" && event.id === "1" && event.status === "done") {
        markFirstDone();
      }
    });
    const download: RunJobDependencies["download"] = (url, { signal }) => {
      if (url.endsWith("/1.png")) {
        return Promise.resolve(image);
      }
      markSlowStarted();
      return new Promise<Buffer>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };
    const completion = store.startJob(
      job.id,
      dependencies(path.join(outputDirectory, "output"), download)
    );

    await Promise.all([slowStarted, firstDone]);
    store.cancelJob(job.id);
    await completion;

    expect(job.items[0]?.status).toBe("done");
    await expect(readFile(path.join(outputDirectory, "output", "1.webp"))).resolves.toBeTruthy();
  });

  it("processes local-buffer items without invoking the downloader", async () => {
    const outputDirectory = await createTemporaryDirectory();
    const image = await fixtureImage();
    const store = new JobStore();
    const job = store.createJob({
      settings: settings(),
      projectFolder: outputDirectory,
      outputFolderName: "output",
      items: [{
        id: "local-1",
        source: { type: "buffer", name: "local.png", buffer: image }
      }]
    });
    const download = vi.fn<RunJobDependencies["download"]>();

    await store.startJob(
      job.id,
      dependencies(path.join(outputDirectory, "output"), download)
    );

    expect(job.items[0]?.status).toBe("done");
    expect(download).not.toHaveBeenCalled();
    expect(job.items[0]?.buffer).toBeUndefined();
  });

  it.each([
    ["subfolder", "url"],
    ["subfolder", "local"],
    ["direct", "url"],
    ["direct", "local"],
    ["download", "url"],
    ["download", "local"]
  ] as const)("runs %s destinations with %s inputs", async (mode, inputMode) => {
    const projectFolder = await createTemporaryDirectory();
    const image = await fixtureImage();
    const source = inputMode === "url"
      ? { type: "url" as const, url: "https://example.test/matrix.png" }
      : { type: "buffer" as const, name: "matrix.png", buffer: image };
    const destination = mode === "subfolder"
      ? {
          mode,
          projectFolder,
          outputFolderName: "images",
          existing: "merge" as const
        }
      : mode === "direct"
        ? {
          mode,
          projectFolder,
          existing: "rename" as const,
          writeReport: false
        }
        : { mode: "download" as const };
    const store = new JobStore();
    const job = store.createJob({
      settings: { ...settings(), destination },
      projectFolder,
      outputFolderName: "unused",
      items: [{ id: `${mode}-${inputMode}`, source }]
    });
    const download = vi.fn(async () => image) as RunJobDependencies["download"];

    await store.startJob(
      job.id,
      dependencies(path.join(projectFolder, "unused"), download)
    );

    expect(job.items[0]?.status).toBe("done");
    expect(job.items[0]?.outputPath).toBeTruthy();
    expect(download).toHaveBeenCalledTimes(inputMode === "url" ? 1 : 0);
    expect(path.dirname(job.items[0]!.outputPath!)).toBe(
      mode === "direct" ? projectFolder : job.outputDirectory
    );
    if (mode === "download") {
      expect(job.outputDirectory.startsWith(DOWNLOAD_OUTPUT_ROOT)).toBe(true);
      temporaryDirectories.push(job.outputDirectory);
    }
    await expect(readFile(job.items[0]!.outputPath!)).resolves.toBeTruthy();
    if (mode === "subfolder") {
      await expect(readFile(path.join(job.outputDirectory, "report.json"), "utf8"))
        .resolves.toContain('"succeeded": 1');
    } else {
      await expect(readFile(path.join(job.outputDirectory, "report.json"))).rejects.toMatchObject({
        code: "ENOENT"
      });
    }
  });

  it.each([
    ["rename", "done", "image-2.webp"],
    ["overwrite", "done", "image.webp"],
    ["skip", "skipped", "image.webp"]
  ] as const)("applies direct collision behavior %s", async (existing, expectedStatus, expectedName) => {
    const projectFolder = await createTemporaryDirectory();
    const outputPath = path.join(projectFolder, "image.webp");
    await writeFile(outputPath, "existing");
    const image = await fixtureImage();
    const store = new JobStore();
    const job = store.createJob({
      settings: {
        ...settings(),
        destination: {
          mode: "direct",
          projectFolder,
          existing,
          writeReport: false
        }
      },
      projectFolder,
      outputFolderName: "",
      items: [{
        id: "image",
        source: { type: "buffer", name: "image.png", buffer: image }
      }]
    });
    await store.startJob(job.id, dependencies(projectFolder, async () => image));

    expect(job.items[0]?.status).toBe(expectedStatus);
    expect(path.basename(job.items[0]?.outputPath ?? outputPath)).toBe(expectedName);
    if (existing === "skip") {
      await expect(readFile(outputPath, "utf8")).resolves.toBe("existing");
    }
  });

  it("refuses direct output to a dangerous filesystem directory", async () => {
    const image = await fixtureImage();
    const store = new JobStore();
    const job = store.createJob({
      settings: {
        ...settings(),
        destination: {
          mode: "direct",
          projectFolder: path.parse(process.cwd()).root,
          existing: "rename",
          writeReport: false
        }
      },
      projectFolder: path.parse(process.cwd()).root,
      outputFolderName: "",
      items: [{
        id: "image",
        source: { type: "buffer", name: "image.png", buffer: image }
      }]
    });

    await expect(store.startJob(job.id)).rejects.toThrow("system or home directory");
    expect(job.status).toBe("failed");
  });

  it("writes a unique report for direct output only when explicitly enabled", async () => {
    const projectFolder = await createTemporaryDirectory();
    const image = await fixtureImage();
    const store = new JobStore();
    const job = store.createJob({
      settings: {
        ...settings(),
        destination: {
          mode: "direct",
          projectFolder,
          existing: "rename",
          writeReport: true
        }
      },
      projectFolder,
      outputFolderName: "",
      items: [{
        id: "image",
        source: { type: "buffer", name: "image.png", buffer: image }
      }]
    });

    await store.startJob(job.id, dependencies(projectFolder, async () => image));

    expect(job.reportPath).toMatch(/^.*\/report-job-\d+-[a-f0-9-]+\.json$/);
    await expect(readFile(job.reportPath!, "utf8")).resolves.toContain('"succeeded": 1');
  });

  it("prunes only terminal jobs after their retention period", () => {
    const store = new JobStore();
    const job = store.createJob({
      settings: settings(),
      projectFolder: process.cwd(),
      outputFolderName: "out",
      items: [{
        id: "1",
        source: { type: "url", url: "https://example.test/1.png" }
      }]
    });
    job.status = "completed";
    job.finishedAt = 100;
    expect(store.pruneExpired(50, 149)).toEqual([]);
    expect(store.pruneExpired(50, 150)).toEqual([job]);
    expect(() => store.getJob(job.id)).toThrow("was not found");
  });

  it("retains grouped download child jobs together until group TTL expires", () => {
    const store = new JobStore();
    const makeGroupedJob = (id: string) => store.createJob({
      reportGroupId: "group-retention-check",
      settings: {
        ...settings(),
        destination: { mode: "download" }
      },
      projectFolder: DOWNLOAD_OUTPUT_ROOT,
      outputFolderName: "unused",
      items: [{
        id,
        source: { type: "url", url: `https://example.test/${id}.png` }
      }]
    });
    const first = makeGroupedJob("first");
    const second = makeGroupedJob("second");
    first.status = "completed";
    first.finishedAt = 100;
    second.status = "completed";
    second.finishedAt = 200;

    expect(store.pruneExpired(50, 249)).toEqual([]);
    expect(store.pruneExpired(50, 250)).toEqual([first, second]);
  });

  it("shares one managed directory across URL/local children in a download group", async () => {
    const outputDirectory = await createTemporaryDirectory();
    const image = await fixtureImage();
    const store = new JobStore();
    const groupId = "batch-shared-directory";
    const first = store.createJob({
      reportGroupId: groupId,
      settings: { ...settings(), destination: { mode: "download" } },
      projectFolder: DOWNLOAD_OUTPUT_ROOT,
      outputFolderName: "unused",
      items: [{
        id: "url-item",
        source: { type: "url", url: "https://example.test/url-image.png" }
      }]
    });
    const second = store.createJob({
      reportGroupId: groupId,
      reportGroupFinal: true,
      settings: { ...settings(), destination: { mode: "download" } },
      projectFolder: DOWNLOAD_OUTPUT_ROOT,
      outputFolderName: "unused",
      items: [{
        id: "local-item",
        source: { type: "buffer", name: "local-image.png", buffer: image }
      }]
    });
    const deps = dependencies(outputDirectory, async () => image);
    await store.startJob(first.id, deps);
    await store.startJob(second.id, deps);

    expect(first.outputDirectory).toBe(second.outputDirectory);
    expect(first.outputDirectory).toBe(getDownloadGroupDirectory(groupId));
    expect(first.items[0]?.outputPath).not.toBe(second.items[0]?.outputPath);
    await expect(readFile(first.items[0]!.outputPath!)).resolves.toBeTruthy();
    await expect(readFile(second.items[0]!.outputPath!)).resolves.toBeTruthy();
    temporaryDirectories.push(first.outputDirectory);
  });

  it("combines small local upload batches into one report.json", async () => {
    const outputDirectory = await createTemporaryDirectory();
    const image = await fixtureImage();
    const store = new JobStore();
    const deps = dependencies(path.join(outputDirectory, "output"), async () => image);
    registerReportSeedItems("local-upload-session", [{
      id: "local-pdf",
      input: "catalog.pdf",
      inputBytes: 1200,
      status: "skipped",
      error: "Not an image."
    }]);
    for (const id of ["local-a", "local-b"]) {
      const job = store.createJob({
        reportGroupId: "local-upload-session",
        ...(id === "local-b" ? { reportGroupFinal: true } : {}),
        settings: settings(),
        projectFolder: outputDirectory,
        outputFolderName: "output",
        items: [{
          id,
          source: { type: "buffer", name: `${id}.png`, buffer: image }
        }]
      });
      await store.startJob(job.id, deps);
    }

    const report = JSON.parse(
      await readFile(path.join(outputDirectory, "output", "report.json"), "utf8")
    ) as {
      items: Array<{ id: string; status: string }>;
      summary: { succeeded: number; skipped: number; inputBytes: number };
    };
    expect(report.items.map((item) => item.id)).toEqual(["local-pdf", "local-a", "local-b"]);
    expect(report.items.map((item) => item.status)).toEqual(["skipped", "done", "done"]);
    expect(report.summary).toMatchObject({ succeeded: 2, skipped: 1 });
    expect(report.summary.inputBytes).toBeLessThan(1200);
  });
});
