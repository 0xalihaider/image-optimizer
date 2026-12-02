import { randomUUID } from "node:crypto";
import { access, open, realpath, stat, unlink } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import express, {
  type ErrorRequestHandler,
  type Request,
  type Response
} from "express";
import multer, { type StorageEngine } from "multer";
import {
  JobSettingsSchema,
  type JobSettings
} from "@image-optimizer/shared";
import {
  JobStore,
  registerReportSeedItems,
  type JobRecord,
  type ReportSeedItem,
  type JobSource,
} from "./pipeline/runJob.js";
import { parseUrlInput } from "./utils/parseUrlInput.js";
import { resolveOutputDir } from "./utils/resolveOutputDir.js";
import { sanitizeFolderName } from "./utils/sanitizeFolderName.js";

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_ITEMS = 200;
const MAX_ACTIVE_JOBS = 1;

interface UploadRequest extends Request {
  apiUploadBytes?: number;
  transferJobSlot?: () => () => void;
}

interface AppOptions {
  store?: JobStore;
  openDirectory?: (directory: string) => Promise<void>;
  startJob?: (store: JobStore, jobId: string) => Promise<unknown>;
  retryJob?: (store: JobStore, jobId: string) => Promise<unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sendError(response: Response, status: number, error: string): void {
  response.status(status).json({ error });
}

function createLimitedMemoryStorage(): StorageEngine {
  return {
    _handleFile(request, file, callback) {
      const req = request as UploadRequest;
      const chunks: Buffer[] = [];
      let fileBytes = 0;
      let settled = false;

      file.stream.on("data", (chunk: Buffer | string) => {
        if (settled) {
          return;
        }
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        fileBytes += buffer.byteLength;
        req.apiUploadBytes = (req.apiUploadBytes ?? 0) + buffer.byteLength;

        if (fileBytes > MAX_FILE_BYTES) {
          settled = true;
          callback(Object.assign(new Error("File too large (limit 50 MB)"), {
            code: "LIMIT_FILE_SIZE"
          }));
          file.stream.resume();
          return;
        }
        if (req.apiUploadBytes > MAX_UPLOAD_BYTES) {
          settled = true;
          callback(Object.assign(new Error("Total uploaded files exceed 100 MB."), {
            code: "LIMIT_TOTAL_SIZE"
          }));
          file.stream.resume();
          return;
        }
        chunks.push(buffer);
      });

      file.stream.on("error", (error) => {
        if (!settled) {
          settled = true;
          callback(error);
        }
      });
      file.stream.on("end", () => {
        if (!settled) {
          settled = true;
          callback(null, {
            buffer: Buffer.concat(chunks, fileBytes),
            size: fileBytes
          });
        }
      });
    },
    _removeFile(_request, file, callback) {
      Reflect.deleteProperty(file, "buffer");
      callback(null);
    }
  };
}

function createUploadMiddleware() {
  return multer({
    storage: createLimitedMemoryStorage(),
    defParamCharset: "utf8",
    limits: {
      fileSize: MAX_FILE_BYTES,
      files: MAX_ITEMS,
      fields: 10,
      fieldSize: 1024 * 1024,
      parts: MAX_ITEMS + 10
    }
  }).array("images", MAX_ITEMS);
}

async function assertWritableDirectory(projectFolder: string): Promise<string> {
  const resolvedProject = await realpath(path.resolve(projectFolder));
  const metadata = await stat(resolvedProject);
  if (!metadata.isDirectory()) {
    throw new Error("Project folder must be an existing directory.");
  }
  await access(resolvedProject);

  const testPath = path.join(resolvedProject, `.image-optimizer-${randomUUID()}.tmp`);
  const handle = await open(testPath, "wx", 0o600);
  try {
    await handle.close();
  } finally {
    await unlink(testPath);
  }
  return resolvedProject;
}

async function ensureOutputInsideCanonicalProject(
  job: JobRecord,
  outputPath: string
): Promise<string> {
  const projectPath = await realpath(job.projectFolder);
  const canonicalOutput = await realpath(outputPath);
  const relative = path.relative(projectPath, canonicalOutput);
  if (
    relative === ".."
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  ) {
    throw new Error("Job output folder is outside the project folder.");
  }
  return canonicalOutput;
}

function parseSettings(value: unknown): JobSettings {
  let settingsValue = value;
  if (typeof value === "string") {
    try {
      settingsValue = JSON.parse(value) as unknown;
    } catch {
      throw new Error("settings must be valid JSON.");
    }
  }
  return JobSettingsSchema.parse(settingsValue);
}

function validateCommonFields(body: Record<string, unknown>): {
  settings: JobSettings;
  projectFolder: string;
  outputFolderName: string;
} {
  const settings = parseSettings(body.settings);
  if (typeof body.projectFolder !== "string" || !body.projectFolder.trim()) {
    throw new Error("projectFolder is required.");
  }
  if (typeof body.outputFolderName !== "string" || !body.outputFolderName.trim()) {
    throw new Error("outputFolderName is required.");
  }
  return {
    settings,
    projectFolder: body.projectFolder,
    outputFolderName: sanitizeFolderName(body.outputFolderName)
  };
}

function getUrls(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ITEMS) {
    throw new Error(`urls must be an array containing 1 to ${MAX_ITEMS} URLs.`);
  }
  if (value.some((url) => typeof url !== "string")) {
    throw new Error("Every URL must be a string.");
  }

  const parsed = parseUrlInput(JSON.stringify(value));
  if (parsed.invalid.length > 0) {
    throw new Error(`Invalid URL: ${parsed.invalid[0]}`);
  }
  if (parsed.duplicatesRemoved > 0) {
    throw new Error("Duplicate URLs are not allowed.");
  }
  return parsed.valid;
}

function getUploadItems(files: Express.Multer.File[]): JobSource[] {
  if (files.length === 0 || files.length > MAX_ITEMS) {
    throw new Error(`Upload 1 to ${MAX_ITEMS} image files.`);
  }
  return files.map((file) => {
    if (!file.buffer || file.size === 0) {
      throw new Error(`Uploaded file "${file.originalname}" is empty.`);
    }
    return {
      type: "buffer",
      buffer: file.buffer,
      name: path.basename(file.originalname)
    };
  });
}

function getUploadItemIds(value: unknown, count: number): string[] {
  if (value === undefined) {
    return Array.from({ length: count }, (_unused, index) => String(index + 1));
  }
  if (typeof value !== "string") {
    throw new Error("itemIds must be a JSON array of strings.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new Error("itemIds must be valid JSON.");
  }
  if (
    !Array.isArray(parsed)
    || parsed.length !== count
    || parsed.some((id) => typeof id !== "string" || !id.trim())
    || new Set(parsed).size !== parsed.length
  ) {
    throw new Error("itemIds must contain a unique ID for every uploaded file.");
  }
  return parsed;
}

function getReportSeedItems(value: unknown): ReportSeedItem[] {
  if (value === undefined) {
    return [];
  }
  if (typeof value !== "string") {
    throw new Error("reportSeedItems must be a JSON array.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new Error("reportSeedItems must be valid JSON.");
  }
  if (
    !Array.isArray(parsed)
    || parsed.length > MAX_ITEMS
    || parsed.some((item) =>
      !isRecord(item)
      || typeof item.id !== "string"
      || !item.id.trim()
      || typeof item.input !== "string"
      || !item.input.trim()
      || (item.status !== "done" && item.status !== "failed" && item.status !== "skipped")
      || (item.error !== undefined && typeof item.error !== "string")
      || (item.outputFile !== undefined && typeof item.outputFile !== "string")
      || (
        item.warnings !== undefined
        && (!Array.isArray(item.warnings) || item.warnings.some((warning) => typeof warning !== "string"))
      )
      || (
        item.inputBytes !== undefined
        && (typeof item.inputBytes !== "number" || !Number.isSafeInteger(item.inputBytes) || item.inputBytes < 0)
      )
      || (
        item.outputBytes !== undefined
        && (typeof item.outputBytes !== "number" || !Number.isSafeInteger(item.outputBytes) || item.outputBytes < 0)
      )
    )
  ) {
    throw new Error("reportSeedItems must contain valid report item details.");
  }
  const ids = parsed.map((item) => (item as Record<string, unknown>).id as string);
  if (new Set(ids).size !== ids.length) {
    throw new Error("reportSeedItems IDs must be unique.");
  }
  return parsed as ReportSeedItem[];
}

async function openDirectory(directory: string): Promise<void> {
  const platform = process.platform;
  const command = platform === "win32"
    ? "explorer"
    : platform === "darwin"
      ? "open"
      : "xdg-open";
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, [directory], {
      detached: true,
      stdio: "ignore",
      shell: false
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

function ensureKnownJobOutput(job: JobRecord): string {
  if (!job.outputDirectory) {
    throw new Error("Job output folder is not available yet.");
  }
  const projectPath = path.resolve(job.projectFolder);
  const outputPath = path.resolve(job.outputDirectory);
  const relative = path.relative(projectPath, outputPath);
  if (
    relative === ".."
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  ) {
    throw new Error("Job output folder is outside the project folder.");
  }
  return outputPath;
}

export function createApp(options: AppOptions = {}) {
  const app = express();
  const store = options.store ?? new JobStore();
  const openFolder = options.openDirectory ?? openDirectory;
  const upload = createUploadMiddleware();
  let activeJobs = 0;
  const reserveJobSlot = (
    request: Request,
    response: Response,
    next: (error?: unknown) => void
  ) => {
    if (activeJobs >= MAX_ACTIVE_JOBS) {
      sendError(response, 429, "Another job is already running.");
      return;
    }

    activeJobs += 1;
    let released = false;
    let transferred = false;
    const release = () => {
      if (!released) {
        released = true;
        activeJobs -= 1;
      }
    };
    (request as UploadRequest).transferJobSlot = () => {
      transferred = true;
      return release;
    };
    response.once("close", () => {
      if (!transferred) {
        release();
      }
    });
    next();
  };

  app.disable("x-powered-by");
  app.use(express.json({ limit: "1mb" }));

  app.get("/api/health", (_request, response) => {
    response.json({ ok: true });
  });

  app.post("/api/validate-paths", async (request, response) => {
    try {
      const body: unknown = request.body;
      if (!isRecord(body)) {
        sendError(response, 400, "Request body must be an object.");
        return;
      }
      if (typeof body.projectFolder !== "string" || !body.projectFolder.trim()) {
        sendError(response, 400, "projectFolder is required.");
        return;
      }
      if (typeof body.outputFolderName !== "string" || !body.outputFolderName.trim()) {
        sendError(response, 400, "outputFolderName is required.");
        return;
      }

      const projectFolder = await assertWritableDirectory(body.projectFolder);
      const folderName = sanitizeFolderName(body.outputFolderName);
      const behavior = body.existingFolderBehavior ?? "merge";
      if (behavior !== "overwrite" && behavior !== "merge" && behavior !== "new") {
        sendError(response, 400, "existingFolderBehavior must be overwrite, merge, or new.");
        return;
      }
      const outputPath = await resolveOutputDir(projectFolder, folderName, behavior);
      response.json({ outputPath, folderName });
    } catch (error) {
      sendError(response, 400, error instanceof Error ? error.message : "Invalid paths.");
    }
  });

  app.post("/api/jobs", reserveJobSlot, (request, response, next) => {
    if (request.is("multipart/form-data")) {
      upload(request, response, (error) => {
        if (error) {
          next(error);
          return;
        }
        next();
      });
      return;
    }
    next();
  }, async (request, response) => {
    try {
      const body: unknown = request.body;
      if (!isRecord(body)) {
        sendError(response, 400, "Request body must be an object.");
        return;
      }
      const common = validateCommonFields(body);
      await assertWritableDirectory(common.projectFolder);
      sanitizeFolderName(common.outputFolderName);

      let items: JobSource[];
      let itemIds: string[];
      let reportGroupId: string | undefined;
      let reportGroupFinal = false;
      let reportSeedItems: ReportSeedItem[] = [];
      if (request.is("multipart/form-data")) {
        items = getUploadItems((request.files as Express.Multer.File[] | undefined) ?? []);
        itemIds = getUploadItemIds(body.itemIds, items.length);
        reportSeedItems = getReportSeedItems(body.reportSeedItems);
        if (body.reportGroupId !== undefined) {
          if (
            typeof body.reportGroupId !== "string"
            || !/^[a-zA-Z0-9-]{1,80}$/.test(body.reportGroupId)
          ) {
            throw new Error("reportGroupId is invalid.");
          }
          reportGroupId = body.reportGroupId;
        }
        if (body.reportGroupFinal !== undefined) {
          if (body.reportGroupFinal !== "true" && body.reportGroupFinal !== "false") {
            throw new Error("reportGroupFinal must be true or false.");
          }
          reportGroupFinal = body.reportGroupFinal === "true";
        }
      } else {
        items = getUrls(body.urls).map((url) => ({ type: "url", url }));
        itemIds = items.map((_item, index) => String(index + 1));
      }

      const outputPath = await resolveOutputDir(
        common.projectFolder,
        common.outputFolderName,
        common.settings.existingFolderBehavior
      );
      const job = store.createJob({
        ...(reportGroupId ? { reportGroupId } : {}),
        ...(reportGroupFinal ? { reportGroupFinal: true } : {}),
        settings: common.settings,
        projectFolder: common.projectFolder,
        outputFolderName: path.basename(outputPath),
        items: items.map((source, index) => ({
          id: itemIds[index]!,
          source
        }))
      });
      if (reportGroupId && reportSeedItems.length > 0) {
        registerReportSeedItems(reportGroupId, reportSeedItems);
      }

      const releaseJobSlot = (request as UploadRequest).transferJobSlot?.()
        ?? (() => undefined);
      void Promise.resolve()
        .then(() => options.startJob?.(store, job.id) ?? store.startJob(job.id))
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          job.status = "failed";
          job.error = message;
          job.events.emit("event", {
            type: "error",
            error: message
          });
        })
        .finally(releaseJobSlot)
        .catch((error: unknown) => {
          releaseJobSlot();
          console.error(`Unable to finalize job ${job.id}:`, error);
        });
      response.status(202).json({ jobId: job.id });
    } catch (error) {
      sendError(response, 400, error instanceof Error ? error.message : "Invalid job.");
    }
  });

  app.get("/api/jobs/:id/events", (request, response) => {
    let job: JobRecord;
    try {
      job = store.getJob(request.params.id!);
    } catch (error) {
      sendError(response, 404, error instanceof Error ? error.message : "Job not found.");
      return;
    }

    response.status(200);
    response.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    response.flushHeaders();
    response.write(`: connected\n\n`);

    const send = (event: unknown) => {
      response.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    for (const item of job.items) {
      send({
        type: "item",
        id: item.id,
        status: item.status,
        ...(item.inputBytes === undefined ? {} : { inputBytes: item.inputBytes }),
        ...(item.outputBytes === undefined ? {} : { outputBytes: item.outputBytes }),
        ...(item.outputPath === undefined ? {} : { outputPath: item.outputPath }),
        ...(item.error === undefined ? {} : { error: item.error })
      });
    }
    if (job.status === "completed" || job.status === "cancelled") {
      const inputBytes = job.items.reduce(
        (sum, item) => sum + (item.inputBytes ?? 0),
        0
      );
      const outputBytes = job.items.reduce(
        (sum, item) => sum + (item.outputBytes ?? 0),
        0
      );
      send({
        type: "summary",
        succeeded: job.items.filter((item) => item.status === "done").length,
        failed: job.items.filter((item) => item.status === "failed").length,
        skipped: job.items.filter((item) => item.status === "skipped").length,
        inputBytes,
        outputBytes,
        savedPercent: inputBytes === 0
          ? 0
          : Math.round(((inputBytes - outputBytes) / inputBytes) * 100)
      });
    }
    if (job.status === "failed" && job.error) {
      send({ type: "error", error: job.error });
    }
    const heartbeat = setInterval(() => {
      response.write(`: heartbeat\n\n`);
    }, 15_000);
    heartbeat.unref();
    job.events.on("event", send);

    const cleanup = () => {
      clearInterval(heartbeat);
      job.events.off("event", send);
    };
    response.on("close", cleanup);
    request.on("aborted", cleanup);
  });

  app.post("/api/jobs/:id/cancel", (request, response) => {
    try {
      store.cancelJob(request.params.id!);
      response.json({ ok: true });
    } catch (error) {
      sendError(response, 400, error instanceof Error ? error.message : "Unable to cancel job.");
    }
  });

  app.post("/api/jobs/:id/retry", reserveJobSlot, (request, response) => {
    try {
      const jobId = request.params.id;
      if (typeof jobId !== "string") {
        throw new Error("Job ID is invalid.");
      }
      const job = store.getJob(jobId);
      const releaseJobSlot = (request as UploadRequest).transferJobSlot?.()
        ?? (() => undefined);
      void Promise.resolve()
        .then(() => options.retryJob?.(store, job.id) ?? store.retryFailed(job.id))
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          job.status = "failed";
          job.error = message;
          job.events.emit("event", {
            type: "error",
            error: message
          });
        })
        .finally(releaseJobSlot)
        .catch((error: unknown) => {
          releaseJobSlot();
          console.error(`Unable to finalize retry for job ${job.id}:`, error);
        });
      response.status(202).json({ jobId: job.id });
    } catch (error) {
      sendError(response, 400, error instanceof Error ? error.message : "Unable to retry job.");
    }
  });

  app.post("/api/open-folder", async (request, response) => {
    try {
      const body: unknown = request.body;
      if (!isRecord(body) || typeof body.jobId !== "string") {
        sendError(response, 400, "jobId is required.");
        return;
      }
      const job = store.getJob(body.jobId);
      const directory = ensureKnownJobOutput(job);
      const canonicalDirectory = await ensureOutputInsideCanonicalProject(job, directory);
      const metadata = await stat(canonicalDirectory);
      if (!metadata.isDirectory()) {
        sendError(response, 400, "Job output path is not a directory.");
        return;
      }
      await openFolder(canonicalDirectory);
      response.json({ ok: true });
    } catch (error) {
      sendError(response, 400, error instanceof Error ? error.message : "Unable to open folder.");
    }
  });

  const errorHandler: ErrorRequestHandler = (error, _request, response, _next) => {
    const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
    const status = code.startsWith("LIMIT_")
      ? 413
      : 400;
    sendError(
      response,
      status,
      error instanceof Error ? error.message : "Request failed."
    );
  };
  app.use(errorHandler);

  return { app, store };
}
