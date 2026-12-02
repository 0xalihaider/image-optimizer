import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobSettings } from "@image-optimizer/shared";
import {
  JobStore,
  registerReportSeedItems,
  type RunJobDependencies
} from "./runJob.js";
import { processImage } from "./process.js";
import { writeImage } from "./write.js";

const temporaryDirectories: string[] = [];

async function createTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "image-job-"));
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
    existingFolderBehavior: "merge"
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
