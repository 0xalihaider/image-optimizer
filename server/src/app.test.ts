import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobSettings } from "@image-optimizer/shared";
import { createApp } from "./app.js";
import { JobStore } from "./pipeline/runJob.js";

const temporaryDirectories: string[] = [];

async function createTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "image-api-"));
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
      folderName: "mugs-images"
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
        settings: settings(),
        urls: ["https://example.com/a.png", "https://example.com/b.png"]
      });

    expect(response.status).toBe(202);
    expect(response.body.jobId).toBeTruthy();
    expect(startJob).toHaveBeenCalledWith(store, response.body.jobId);
    expect(store.getJob(response.body.jobId).items).toHaveLength(2);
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
});
