import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import path from "node:path";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobSettings } from "@image-optimizer/shared";
import { createApp } from "./app.js";
import {
  DOWNLOAD_OUTPUT_ROOT,
  getDownloadGroupDirectory,
  JobStore
} from "./pipeline/runJob.js";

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

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  );
});

describe("API routes", () => {
  it("validates a writable project folder and returns sanitized output path", async () => {
    const projectFolder = await createTemporaryDirectory();
    const { app } = createApp();

    const response = await request(app)
      .post("/api/validate-paths")
      .send({ projectFolder, outputFolderName: "mugs images" });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      outputPath: path.join(projectFolder, "mugs-images"),
      folderName: "mugs-images",
      empty: true,
      isEmpty: true,
      warning: null
    });
  });

  it("accepts a destination object and returns useful direct-output validation", async () => {
    const projectFolder = await createTemporaryDirectory();
    await writeFile(path.join(projectFolder, "existing.txt"), "keep");
    const { app } = createApp();
    const response = await request(app)
      .post("/api/validate-paths")
      .send({
        destination: {
          mode: "direct",
          projectFolder,
          existing: "skip",
          writeReport: false
        }
      });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      outputPath: projectFolder,
      folderName: path.basename(projectFolder),
      empty: false,
      isEmpty: false,
      warning: "Existing files are kept; output files with matching names will be skipped."
    });
  });

  it("accepts a download destination without client paths and explains its output", async () => {
    const { app } = createApp();
    const response = await request(app)
      .post("/api/validate-paths")
      .send({
        destination: { mode: "download" },
        projectFolder: "/client/path/is-ignored"
      });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      outputPath: null,
      folderName: null,
      empty: true,
      isEmpty: true,
      warning: "Output will be staged in a temporary job folder and downloaded as a ZIP."
    });
  });

  it("keeps top-level legacy existingFolderBehavior optional", async () => {
    const projectFolder = await createTemporaryDirectory();
    const { app } = createApp();
    const response = await request(app)
      .post("/api/validate-paths")
      .send({
        projectFolder,
        outputFolderName: "legacy",
        existingFolderBehavior: "new"
      });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      outputPath: path.join(projectFolder, "legacy"),
      folderName: "legacy",
      empty: true,
      warning: null
    });
  });

  it("returns a consistent error for an invalid project folder", async () => {
    const { app } = createApp();
    const response = await request(app)
      .post("/api/validate-paths")
      .send({ projectFolder: "/path/that/does/not/exist", outputFolderName: "images" });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: expect.any(String) });
  });

  it("refuses direct output to the filesystem root before attempting a write", async () => {
    const { app } = createApp();
    const response = await request(app)
      .post("/api/validate-paths")
      .send({
        destination: {
          mode: "direct",
          projectFolder: path.parse(process.cwd()).root,
          existing: "rename",
          writeReport: false
        }
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toContain("system or home directory");
  });

  it("creates a JSON URL job with validated settings", async () => {
    const projectFolder = await createTemporaryDirectory();
    const store = new JobStore();
    const startJob = vi.fn(async () => undefined);
    const { app } = createApp({ store, startJob });

    const response = await request(app)
      .post("/api/jobs")
      .send({
        projectFolder,
        outputFolderName: "out",
        settings: {
          format: "webp",
          fit: "inside",
          quality: 80,
          allowUpscale: false,
          background: "#ffffff",
          filenamePattern: "original",
          existingFolderBehavior: "new"
        },
        urls: ["https://example.com/a.png", "https://example.com/b.png"]
      });

    expect(response.status).toBe(202);
    expect(response.body.jobId).toBeTruthy();
    expect(startJob).toHaveBeenCalledWith(store, response.body.jobId);
    expect(store.getJob(response.body.jobId).items).toHaveLength(2);
    expect(store.getJob(response.body.jobId).settings.destination).toMatchObject({
      mode: "subfolder",
      existing: "newNumbered"
    });
  });

  it("rejects malformed or duplicate URLs with the shared error format", async () => {
    const projectFolder = await createTemporaryDirectory();
    const { app } = createApp();
    const response = await request(app)
      .post("/api/jobs")
      .send({
        projectFolder,
        outputFolderName: "out",
        settings: settings(),
        urls: ["https://example.com/a.png", "https://example.com/a.png"]
      });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "Duplicate URLs are not allowed." });
  });

  it("rejects URL batches of 500 items above the supported batch limit", async () => {
    const projectFolder = await createTemporaryDirectory();
    const { app } = createApp();
    const response = await request(app)
      .post("/api/jobs")
      .send({
        projectFolder,
        outputFolderName: "out",
        settings: settings(),
        urls: Array.from({ length: 500 }, (_unused, index) =>
          `https://example.com/${index}.png`
        )
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toContain("1 to 200 URLs");
  });

  it("accepts multipart settings and local image files", async () => {
    const projectFolder = await createTemporaryDirectory();
    const store = new JobStore();
    const { app } = createApp({
      store,
      startJob: async () => undefined
    });

    const response = await request(app)
      .post("/api/jobs")
      .field("projectFolder", projectFolder)
      .field("outputFolderName", "uploads")
      .field("settings", JSON.stringify(settings()))
      .field("reportGroupId", "upload-session")
      .field("reportGroupFinal", "true")
      .field("itemIds", JSON.stringify(["local-image-id"]))
      .field("reportSeedItems", JSON.stringify([{
        id: "local-pdf-id",
        input: "catalog.pdf",
        status: "skipped",
        inputBytes: 1200,
        error: "Not an image."
      }]))
      .attach("images", Buffer.from("sample-image-bytes"), "मग 1.png");

    expect(response.status).toBe(202);
    const job = store.getJob(response.body.jobId);
    expect(job.items).toHaveLength(1);
    expect(job.reportGroupId).toBe("upload-session");
    expect(job.reportGroupFinal).toBe(true);
    expect(job.items[0]?.id).toBe("local-image-id");
    expect(job.items[0]?.source).toBe("मग 1.png");
  });

  it.each([
    ["direct", "urls"],
    ["download", "urls"],
    ["direct", "local"],
    ["download", "local"]
  ] as const)("creates a %s job for %s inputs without trusting download paths", async (mode, inputMode) => {
    const projectFolder = await createTemporaryDirectory();
    const store = new JobStore();
    const { app } = createApp({ store, startJob: async () => undefined });
    const destination = mode === "direct"
      ? {
          mode,
          projectFolder,
          existing: "skip",
          writeReport: false
        }
      : { mode };
    const jobSettings = {
      format: "webp",
      fit: "inside",
      quality: 80,
      allowUpscale: false,
      background: "#ffffff",
      filenamePattern: "original",
      destination
    };

    const response = inputMode === "urls"
      ? await request(app)
        .post("/api/jobs")
        .send({
          projectFolder: mode === "download" ? "/client/path/must-not-be-used" : projectFolder,
          outputFolderName: "images",
          settings: jobSettings,
          urls: ["https://example.test/a.png"]
        })
      : await request(app)
        .post("/api/jobs")
        .field("projectFolder", mode === "download" ? "/client/path/must-not-be-used" : projectFolder)
        .field("outputFolderName", "images")
        .field("settings", JSON.stringify({
          ...jobSettings,
          existingFolderBehavior: "merge"
        }))
        .attach("images", Buffer.from("image"), "local.png");

    expect(response.status).toBe(202);
    const job = store.getJob(response.body.jobId);
    expect(job.settings.destination.mode).toBe(mode);
    expect(job.projectFolder).toBe(mode === "download" ? DOWNLOAD_OUTPUT_ROOT : projectFolder);
    expect(job.items[0]?.source).toBe(inputMode === "urls"
      ? "https://example.test/a.png"
      : "local.png");
  });

  it("rejects reused completed item IDs inside a download group", async () => {
    const projectFolder = await createTemporaryDirectory();
    const store = new JobStore();
    const { app } = createApp({ store, startJob: async () => undefined });
    const destinationSettings = {
      format: "webp",
      fit: "inside",
      quality: 80,
      allowUpscale: false,
      background: "#ffffff",
      filenamePattern: "original",
      destination: { mode: "download" }
    };
    const first = await request(app)
      .post("/api/jobs")
      .field("projectFolder", projectFolder)
      .field("outputFolderName", "ignored")
      .field("settings", JSON.stringify(destinationSettings))
      .field("reportGroupId", "unique-item-id-group")
      .field("itemIds", JSON.stringify(["shared-item-id"]))
      .attach("images", Buffer.from("first"), "first.png");
    expect(first.status).toBe(202);
    store.getJob(first.body.jobId).items[0]!.status = "done";

    const duplicate = await request(app)
      .post("/api/jobs")
      .field("projectFolder", projectFolder)
      .field("outputFolderName", "ignored")
      .field("settings", JSON.stringify(destinationSettings))
      .field("reportGroupId", "unique-item-id-group")
      .field("itemIds", JSON.stringify(["shared-item-id"]))
      .attach("images", Buffer.from("second"), "second.png");
    expect(duplicate.status).toBe(400);
    expect(duplicate.body.error).toContain("already present in this download group");
  });

  it("limits the server to one active job so uploaded buffers stay bounded", async () => {
    const projectFolder = await createTemporaryDirectory();
    const store = new JobStore();
    let finishJob!: () => void;
    const jobGate = new Promise<void>((resolve) => {
      finishJob = resolve;
    });
    const { app } = createApp({
      store,
      startJob: async () => jobGate
    });
    const first = await request(app)
      .post("/api/jobs")
      .field("projectFolder", projectFolder)
      .field("outputFolderName", "uploads")
      .field("settings", JSON.stringify(settings()))
      .attach("images", Buffer.from("first image"), "first.png");
    expect(first.status).toBe(202);

    const second = await request(app)
      .post("/api/jobs")
      .field("projectFolder", projectFolder)
      .field("outputFolderName", "uploads")
      .field("settings", JSON.stringify(settings()))
      .attach("images", Buffer.from("second image"), "second.png");

    expect(second.status).toBe(429);
    expect(second.body).toEqual({ error: "Another job is already running." });
    finishJob();
  });

  it("streams event-shaped progress for a known job and rejects unknown jobs", async () => {
    const store = new JobStore();
    const job = store.createJob({
      settings: settings(),
      projectFolder: await createTemporaryDirectory(),
      outputFolderName: "out",
      items: [{
        id: "1",
        source: { type: "url", url: "https://example.com/a.png" }
      }]
    });
    const { app } = createApp({ store });

    const unknown = await request(app).get("/api/jobs/missing/events");
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual({ error: expect.any(String) });

    job.events.emit("event", { type: "item", id: "1", status: "downloading" });
    const privateOutputPath = path.join(DOWNLOAD_OUTPUT_ROOT, "job", "secret.webp");
    const downloadJob = store.createJob({
      settings: {
        ...settings(),
        destination: { mode: "download" }
      },
      projectFolder: DOWNLOAD_OUTPUT_ROOT,
      outputFolderName: "unused",
      items: [{
        id: "download-item",
        source: { type: "url", url: "https://example.com/secret.png" }
      }]
    });
    downloadJob.status = "completed";
    downloadJob.outputDirectory = path.dirname(privateOutputPath);
    downloadJob.items[0]!.status = "done";
    downloadJob.items[0]!.outputPath = privateOutputPath;
    const httpServer = createServer(app);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const address = httpServer.address();
    if (!address || typeof address === "string") {
      throw new Error("Test HTTP server failed to bind.");
    }
    const controller = new AbortController();
    try {
      const response = await fetch(
        `http://127.0.0.1:${address.port}/api/jobs/${job.id}/events`,
        { signal: controller.signal }
      );
      expect(response.headers.get("content-type")).toMatch(/text\/event-stream/);
      expect(await response.body?.getReader().read()).toMatchObject({ done: false });

      const downloadController = new AbortController();
      const downloadEvents = await fetch(
        `http://127.0.0.1:${address.port}/api/jobs/${downloadJob.id}/events`,
        { signal: downloadController.signal }
      );
      const reader = downloadEvents.body?.getReader();
      let payload = "";
      while (!payload.includes("download-item")) {
        const chunk = await reader?.read();
        if (!chunk || chunk.done) break;
        payload += new TextDecoder().decode(chunk.value);
      }
      expect(payload).toContain("download-item");
      expect(payload).not.toContain(privateOutputPath);
      downloadController.abort();
    } finally {
      controller.abort();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("cancels a known running job and reports consistent errors", async () => {
    const store = new JobStore();
    const job = store.createJob({
      settings: settings(),
      projectFolder: await createTemporaryDirectory(),
      outputFolderName: "out",
      items: [{
        id: "1",
        source: { type: "url", url: "https://example.com/a.png" }
      }]
    });
    job.status = "running";
    const { app } = createApp({ store });

    const response = await request(app).post(`/api/jobs/${job.id}/cancel`);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true });

    const missing = await request(app).post("/api/jobs/missing/cancel");
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual({ error: expect.any(String) });
  });

  it("retries failed items for a known job", async () => {
    const store = new JobStore();
    const job = store.createJob({
      settings: settings(),
      projectFolder: await createTemporaryDirectory(),
      outputFolderName: "out",
      items: [{
        id: "1",
        source: { type: "url", url: "https://example.com/a.png" }
      }]
    });
    job.status = "completed";
    job.items[0]!.status = "failed";
    const retryJob = vi.fn(async () => undefined);
    const { app } = createApp({ store, retryJob });

    const response = await request(app).post(`/api/jobs/${job.id}/retry`);
    expect(response.status).toBe(202);
    expect(response.body).toEqual({ jobId: job.id });
    expect(retryJob).toHaveBeenCalledWith(store, job.id);
  });

  it("opens only a known job output directory inside its project", async () => {
    const projectFolder = await createTemporaryDirectory();
    const outputDirectory = path.join(projectFolder, "out");
    await mkdir(outputDirectory);
    const store = new JobStore();
    const job = store.createJob({
      settings: settings(),
      projectFolder,
      outputFolderName: "out",
      items: [{
        id: "1",
        source: { type: "url", url: "https://example.com/a.png" }
      }]
    });
    job.outputDirectory = outputDirectory;
    const openDirectory = vi.fn(async () => undefined);
    const { app } = createApp({ store, openDirectory });

    const response = await request(app)
      .post("/api/open-folder")
      .send({ jobId: job.id });
    expect(response.status).toBe(200);
    expect(openDirectory).toHaveBeenCalledWith(outputDirectory);

    const unknown = await request(app)
      .post("/api/open-folder")
      .send({ jobId: "unknown" });
    expect(unknown.status).toBe(400);
    expect(unknown.body).toEqual({ error: expect.any(String) });
  });

  it("lists, downloads, archives, and deletes only final files owned by a job", async () => {
    const projectFolder = await createTemporaryDirectory();
    const outputDirectory = path.join(projectFolder, "out");
    const outputPath = path.join(outputDirectory, "safe-image.webp");
    const unrelatedPath = path.join(outputDirectory, "unrelated.txt");
    await mkdir(outputDirectory);
    await writeFile(outputPath, "owned-output");
    await writeFile(unrelatedPath, "not a job output");
    const store = new JobStore();
    const job = store.createJob({
      settings: settings(),
      projectFolder,
      outputFolderName: "out",
      items: [{
        id: "image-id",
        source: { type: "url", url: "https://example.test/input.png" }
      }]
    });
    job.status = "completed";
    job.outputDirectory = outputDirectory;
    job.items[0]!.status = "done";
    job.items[0]!.outputPath = outputPath;
    const { app } = createApp({ store });

    const listing = await request(app).get(`/api/jobs/${job.id}/files`);
    expect(listing.status).toBe(200);
    expect(listing.body.files).toEqual([{
      id: "image-id",
      name: "safe-image.webp",
      size: Buffer.byteLength("owned-output")
    }]);

    const download = await request(app).get(`/api/jobs/${job.id}/files/safe-image.webp`);
    expect(download.status, download.text).toBe(200);
    expect(Buffer.from(download.body).toString()).toBe("owned-output");
    const unknown = await request(app).get(`/api/jobs/${job.id}/files/unrelated.txt`);
    expect(unknown.status).toBe(404);
    const traversal = await request(app)
      .get(`/api/jobs/${job.id}/files/%2E%2E%2Funrelated.txt`);
    expect(traversal.status).not.toBe(200);

    const archive = await request(app)
      .get(`/api/jobs/${job.id}/archive`)
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        response.on("end", () => callback(null, Buffer.concat(chunks)));
      });
    expect(archive.status, archive.text).toBe(200);
    expect(archive.headers["content-type"]).toMatch(/application\/zip/);
    expect(archive.body.subarray(0, 2).toString()).toBe("PK");
    expect(archive.body.toString("utf8")).toContain("safe-image.webp");
    expect(archive.body.toString("utf8")).not.toContain("unrelated.txt");

    const deleted = await request(app).delete(`/api/jobs/${job.id}/files`);
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ deleted: 1 });
    await expect(stat(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await stat(unrelatedPath)).toBeTruthy();
    const deletedJob = await request(app).delete(`/api/jobs/${job.id}`);
    expect(deletedJob.status).toBe(200);
    expect(() => store.getJob(job.id)).toThrow("was not found");
  });

  it("lists and archives all outputs from grouped download child jobs via the last child ID", async () => {
    const store = new JobStore();
    const groupId = "download-child-group";
    const outputDirectory = getDownloadGroupDirectory(groupId);
    await mkdir(outputDirectory, { recursive: true });
    const childFiles = ["first.webp", "second.webp"];
    await Promise.all(childFiles.map((name) =>
      writeFile(path.join(outputDirectory, name), name)
    ));
    const unrelated = path.join(outputDirectory, "not-a-job-output.txt");
    await writeFile(unrelated, "preserve");
    const first = store.createJob({
      reportGroupId: groupId,
      settings: { ...settings(), destination: { mode: "download" } },
      projectFolder: DOWNLOAD_OUTPUT_ROOT,
      outputFolderName: "unused",
      items: [{
        id: "first-item",
        source: { type: "url", url: "https://example.test/first.png" }
      }]
    });
    const last = store.createJob({
      reportGroupId: groupId,
      reportGroupFinal: true,
      settings: { ...settings(), destination: { mode: "download" } },
      projectFolder: DOWNLOAD_OUTPUT_ROOT,
      outputFolderName: "unused",
      items: [{
        id: "second-item",
        source: { type: "buffer", name: "second.png", buffer: Buffer.from("input") }
      }]
    });
    for (const [job, itemIndex] of [[first, 0], [last, 1]] as const) {
      job.status = "completed";
      job.outputDirectory = outputDirectory;
      job.items[0]!.status = "done";
      job.items[0]!.outputPath = path.join(outputDirectory, childFiles[itemIndex]!);
    }
    const { app } = createApp({ store });

    const listing = await request(app).get(`/api/jobs/${last.id}/files`);
    expect(listing.status).toBe(200);
    expect(listing.body.files.map((file: { id: string; name: string }) => ({
      id: file.id,
      name: file.name
    }))).toEqual([
      { id: "first-item", name: "first.webp" },
      { id: "second-item", name: "second.webp" }
    ]);

    const secondFile = await request(app).get(`/api/jobs/${last.id}/files/first.webp`);
    expect(secondFile.status).toBe(200);
    expect(Buffer.from(secondFile.body).toString()).toBe("first.webp");
    const archive = await request(app)
      .get(`/api/jobs/${last.id}/zip`)
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        response.on("end", () => callback(null, Buffer.concat(chunks)));
      });
    expect(archive.status).toBe(200);
    expect(archive.body.toString("utf8")).toContain("first.webp");
    expect(archive.body.toString("utf8")).toContain("second.webp");
    const deleted = await request(app).delete(`/api/jobs/${last.id}/files`);
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ deleted: 2 });
    await expect(stat(path.join(outputDirectory, "first.webp"))).rejects.toMatchObject({
      code: "ENOENT"
    });
    expect(await stat(unrelated)).toBeTruthy();
    temporaryDirectories.push(outputDirectory);
  });

  it("expires completed grouped download jobs and their output using an injected short TTL", async () => {
    const store = new JobStore();
    const groupId = "short-ttl-group";
    const outputDirectory = getDownloadGroupDirectory(groupId);
    await mkdir(outputDirectory, { recursive: true });
    const outputFile = path.join(outputDirectory, "expired.webp");
    await writeFile(outputFile, "expired output");
    const job = store.createJob({
      reportGroupId: groupId,
      reportGroupFinal: true,
      settings: { ...settings(), destination: { mode: "download" } },
      projectFolder: DOWNLOAD_OUTPUT_ROOT,
      outputFolderName: "unused",
      items: [{
        id: "expired-item",
        source: { type: "url", url: "https://example.test/expired.png" }
      }]
    });
    job.status = "completed";
    job.finishedAt = Date.now();
    job.outputDirectory = outputDirectory;
    job.items[0]!.status = "done";
    job.items[0]!.outputPath = outputFile;
    createApp({ store, jobTtlMs: 30, cleanupIntervalMs: 5 });

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(() => store.getJob(job.id)).toThrow("was not found");
    await expect(stat(outputFile)).rejects.toMatchObject({ code: "ENOENT" });
    temporaryDirectories.push(outputDirectory);
  });
});
