import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, lstat, open, readdir, realpath, rm, rmdir, stat, unlink } from "node:fs/promises";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import path from "node:path";
import { ZipArchive } from "archiver";
import express, {
  type ErrorRequestHandler,
  type Request,
  type Response
} from "express";
import multer, { type StorageEngine } from "multer";
import {
  DestinationSchema,
  JobSettingsSchema,
  type Destination,
  type JobSettings
} from "@image-optimizer/shared";
import {
  assertSafeDirectDirectory,
  DOWNLOAD_OUTPUT_ROOT,
  getDownloadGroupDirectory,
  JobStore,
  pruneGroupedReports,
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
const JOB_TTL_MS = 30 * 60 * 1000;
const DOWNLOAD_ROOT_STARTUP_CLEANUP = cleanupManagedDownloadRoot();
void DOWNLOAD_ROOT_STARTUP_CLEANUP.catch((error: unknown) => {
  console.error("Unable to clean the managed download directory at startup:", error);
});
let exitCleanupRegistered = false;

interface UploadRequest extends Request {
  apiUploadBytes?: number;
  transferJobSlot?: () => () => void;
}

interface AppOptions {
  store?: JobStore;
  openDirectory?: (directory: string) => Promise<void>;
  startJob?: (store: JobStore, jobId: string) => Promise<unknown>;
  retryJob?: (store: JobStore, jobId: string) => Promise<unknown>;
  jobTtlMs?: number;
  cleanupIntervalMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sendError(response: Response, status: number, error: string): void {
  response.status(status).json({ error });
}

async function cleanupManagedDownloadRoot(): Promise<void> {
  const expectedRoot = path.resolve(path.join(tmpdir(), "image-tool"));
  if (path.resolve(DOWNLOAD_OUTPUT_ROOT) !== expectedRoot) {
    throw new Error("Managed download cleanup root does not match the application temp root.");
  }
  await rm(expectedRoot, { recursive: true, force: true });
}

function registerExitCleanup(): void {
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true;
    process.once("exit", () => {
      const expectedRoot = path.resolve(path.join(tmpdir(), "image-tool"));
      if (path.resolve(DOWNLOAD_OUTPUT_ROOT) === expectedRoot) {
        rmSync(expectedRoot, { recursive: true, force: true });
      }
    });
  }
}

function scheduleJobCleanup(
  store: JobStore,
  ttlMs = JOB_TTL_MS,
  intervalMs = 60 * 1000
): void {
  const timer = setInterval(() => {
    pruneGroupedReports(ttlMs);
    const expiredJobs = store.pruneExpired(ttlMs);
    const expiredDownloadDirectories = new Set(
      expiredJobs.flatMap((job) =>
        job.settings.destination.mode === "download" && job.outputDirectory
          ? [job.outputDirectory]
          : []
      )
    );
    for (const directory of expiredDownloadDirectories) {
      const directoryJobs = expiredJobs.filter((job) =>
        job.outputDirectory === directory
      );
      void cleanupDownloadOutput(directory, directoryJobs).catch((error: unknown) => {
        console.error(`Unable to clean expired download directory ${directory}:`, error);
      });
    }
  }, intervalMs);
  timer.unref();
}

async function cleanupDownloadOutput(outputDirectory: string, jobs: JobRecord[]): Promise<void> {
  const [canonicalRoot, canonicalOutput] = await Promise.all([
    realpath(DOWNLOAD_OUTPUT_ROOT).catch(() => ""),
    realpath(outputDirectory).catch(() => "")
  ]);
  if (!canonicalRoot || !canonicalOutput || !isPathInside(canonicalOutput, canonicalRoot)) {
    return;
  }
  for (const job of jobs) {
    for (const item of job.items) {
      if (!item.outputPath) continue;
      const filePath = path.resolve(item.outputPath);
      if (path.dirname(filePath) !== canonicalOutput) continue;
      const canonicalFile = await realpath(filePath).catch(() => "");
      if (canonicalFile && path.dirname(canonicalFile) === canonicalOutput) {
        await unlink(canonicalFile).catch((error: unknown) => {
          if (!isRecord(error) || error.code !== "ENOENT") throw error;
        });
      }
    }
  }
  try {
    await rmdir(canonicalOutput);
  } catch (error) {
    if (!isRecord(error) || (error.code !== "ENOENT" && error.code !== "ENOTEMPTY")) {
      throw error;
    }
  }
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
  const destination = settings.destination;
  const projectFolder = destination.mode === "download"
    ? DOWNLOAD_OUTPUT_ROOT
    : destination.projectFolder
      ?? (typeof body.projectFolder === "string" ? body.projectFolder : undefined);
  if (!projectFolder?.trim()) {
    throw new Error("projectFolder is required.");
  }
  const outputFolderName = destination.mode === "subfolder"
    ? destination.outputFolderName
      ?? (typeof body.outputFolderName === "string" ? body.outputFolderName : undefined)
    : destination.mode === "download" ? randomUUID() : "";
  if (destination.mode === "subfolder" && !outputFolderName?.trim()) {
    throw new Error("outputFolderName is required.");
  }
  return {
    settings,
    projectFolder,
    outputFolderName: destination.mode === "subfolder"
      ? sanitizeFolderName(outputFolderName!)
      : outputFolderName ?? ""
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
      || (
        item.outputFile !== undefined
        && (
          typeof item.outputFile !== "string"
          || item.outputFile === "."
          || item.outputFile === ".."
          || item.outputFile !== path.basename(item.outputFile)
          || item.outputFile.includes("\\")
        )
      )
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

interface KnownJobFile {
  id: string;
  name: string;
  path: string;
  size: number;
}

function isPathInside(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative !== ""
    && relative !== ".."
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

async function getKnownJobFiles(job: JobRecord, store: JobStore): Promise<KnownJobFile[]> {
  if (!job.outputDirectory) {
    throw new Error("Job output folder is not available yet.");
  }
  const knownOutput = ensureKnownJobOutput(job);
  let outputDirectory: string;
  try {
    outputDirectory = await ensureOutputInsideCanonicalProject(job, knownOutput);
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
  const groupedDownload = job.settings.destination.mode === "download" && job.reportGroupId;
  const sourceJobs = groupedDownload
    ? store.listJobs()
      .filter((candidate) =>
        candidate.reportGroupId === job.reportGroupId
        && candidate.settings.destination.mode === "download"
      )
      .sort((left, right) => left.createdAt - right.createdAt)
    : [job];
  const latestItems = new Map<string, { owner: JobRecord; item: JobRecord["items"][number] }>();
  for (const owner of sourceJobs) {
    for (const item of owner.items) {
      latestItems.set(item.id, { owner, item });
    }
  }
  const filesByName = new Map<string, KnownJobFile>();
  for (const { owner, item } of latestItems.values()) {
    if (item.status !== "done" || !item.outputPath) {
      continue;
    }
    const itemPath = path.resolve(item.outputPath);
    const name = path.basename(itemPath);
    if (
      name === "." || name === ".."
      || name.includes("/") || name.includes("\\")
      || !owner.outputDirectory
      || path.dirname(itemPath) !== path.resolve(owner.outputDirectory)
      || path.resolve(owner.outputDirectory) !== path.resolve(job.outputDirectory)
    ) {
      continue;
    }
    try {
      const metadata = await lstat(itemPath);
      if (!metadata.isFile()) {
        continue;
      }
      const canonicalFile = await realpath(itemPath);
      if (
        path.dirname(canonicalFile) !== outputDirectory
        || !isPathInside(canonicalFile, outputDirectory)
      ) {
        continue;
      }
      filesByName.set(name, {
        id: item.id,
        name,
        path: canonicalFile,
        size: metadata.size
      });
    } catch (error) {
      if (
        typeof error === "object"
        && error !== null
        && "code" in error
        && error.code === "ENOENT"
      ) {
        continue;
      }
      throw error;
    }
  }
  return [...filesByName.values()];
}

async function removeKnownJobFiles(job: JobRecord, store: JobStore): Promise<number> {
  if (!job.outputDirectory) {
    return 0;
  }
  const files = await getKnownJobFiles(job, store);
  await Promise.all(files.map((file) => unlink(file.path)));
  if (job.reportPath && (!job.reportGroupId || job.reportGroupFinal)) {
    const reportPath = path.resolve(job.reportPath);
    if (path.dirname(reportPath) !== path.resolve(job.outputDirectory)) {
      throw new Error("Job report path is outside the output folder.");
    }
    try {
      const metadata = await lstat(reportPath);
      if (metadata.isFile()) {
        await unlink(reportPath);
      }
    } catch (error) {
      if (
        typeof error !== "object"
        || error === null
        || !("code" in error)
        || error.code !== "ENOENT"
      ) {
        throw error;
      }
    }
  }
  if (job.settings.destination.mode === "download") {
    const canonicalRoot = await realpath(DOWNLOAD_OUTPUT_ROOT).catch(() => "");
    const canonicalOutput = await realpath(job.outputDirectory).catch(() => "");
    if (canonicalRoot && canonicalOutput && isPathInside(canonicalOutput, canonicalRoot)) {
      await rmdir(canonicalOutput).catch((error: unknown) => {
        if (!isRecord(error) || (error.code !== "ENOENT" && error.code !== "ENOTEMPTY")) {
          throw error;
        }
      });
    }
  }
  const affectedJobs = job.reportGroupId && job.settings.destination.mode === "download"
    ? store.listJobs().filter((candidate) => candidate.reportGroupId === job.reportGroupId)
    : [job];
  for (const affectedJob of affectedJobs) {
    for (const item of affectedJob.items) {
      item.outputPath = undefined;
      item.outputBytes = undefined;
    }
  }
  return files.length;
}

export function createApp(options: AppOptions = {}) {
  const app = express();
  const store = options.store ?? new JobStore();
  const openFolder = options.openDirectory ?? openDirectory;
  const upload = createUploadMiddleware();
  scheduleJobCleanup(
    store,
    options.jobTtlMs ?? JOB_TTL_MS,
    options.cleanupIntervalMs ?? 60 * 1000
  );
  registerExitCleanup();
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
      const settings = body.settings === undefined ? undefined : parseSettings(body.settings);
      const rawDestination = body.destination
        ?? settings?.destination;
      let destination: Destination;
      if (rawDestination !== undefined) {
        destination = DestinationSchema.parse(rawDestination);
      } else {
        const behavior = body.existingFolderBehavior ?? "merge";
        if (behavior !== "overwrite" && behavior !== "merge" && behavior !== "new") {
          throw new Error("existingFolderBehavior must be overwrite, merge, or new.");
        }
        destination = {
          mode: "subfolder",
          existing: behavior === "new" ? "newNumbered" : behavior
        };
      }

      if (destination.mode === "download") {
        response.json({
          outputPath: null,
          folderName: null,
          empty: true,
          isEmpty: true,
          warning: "Output will be staged in a temporary job folder and downloaded as a ZIP."
        });
        return;
      }
      const requestedProjectFolder = destination.projectFolder ?? body.projectFolder;
      if (typeof requestedProjectFolder !== "string" || !requestedProjectFolder.trim()) {
        throw new Error("projectFolder is required.");
      }
      if (destination.mode === "direct") {
        const safeDirectory = await assertSafeDirectDirectory(requestedProjectFolder);
        await assertWritableDirectory(safeDirectory);
        const empty = (await readdir(safeDirectory)).length === 0;
        const warning = empty
          ? null
          : destination.existing === "overwrite"
            ? "Existing files are kept; output files with matching names will be overwritten."
            : destination.existing === "skip"
              ? "Existing files are kept; output files with matching names will be skipped."
              : "Existing files are kept; output name conflicts will be renamed.";
        response.json({
          outputPath: safeDirectory,
          folderName: path.basename(safeDirectory),
          empty,
          isEmpty: empty,
          warning
        });
        return;
      }
      const projectFolder = await assertWritableDirectory(requestedProjectFolder);
      const requestedFolderName = destination.outputFolderName ?? body.outputFolderName;
      if (typeof requestedFolderName !== "string" || !requestedFolderName.trim()) {
        throw new Error("outputFolderName is required.");
      }
      const folderName = sanitizeFolderName(requestedFolderName);
      const outputPath = await resolveOutputDir(
        projectFolder,
        folderName,
        destination.existing === "newNumbered" ? "new" : destination.existing
      );
      const empty = (await readdir(outputPath).catch(() => [])).length === 0;
      const warning = empty
        ? null
        : destination.existing === "overwrite"
          ? "Existing files are kept; output files with matching names will be overwritten."
          : "Existing files are kept; output name conflicts will be renamed.";
      response.json({
        outputPath,
        folderName,
        empty,
        isEmpty: empty,
        warning
      });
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
      await DOWNLOAD_ROOT_STARTUP_CLEANUP;
      const projectFolder = common.settings.destination.mode === "download"
        ? DOWNLOAD_OUTPUT_ROOT
        : common.settings.destination.mode === "direct"
          ? await assertWritableDirectory(await assertSafeDirectDirectory(common.projectFolder))
          : await assertWritableDirectory(common.projectFolder);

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
        if (reportGroupId && common.settings.destination.mode === "download") {
          const previousItems = store.listJobs()
            .filter((candidate) =>
              candidate.reportGroupId === reportGroupId
              && candidate.settings.destination.mode === "download"
            )
            .flatMap((candidate) => candidate.items);
          const duplicateId = itemIds.find((id) =>
            previousItems.some((item) =>
              item.id === id
              && item.status !== "failed"
              && item.status !== "skipped"
            )
          );
          if (duplicateId) {
            throw new Error(`Item ID "${duplicateId}" is already present in this download group.`);
          }
        }
      } else {
        items = getUrls(body.urls).map((url) => ({ type: "url", url }));
        itemIds = items.map((_item, index) => String(index + 1));
      }

      const outputPath = common.settings.destination.mode === "subfolder"
        ? await resolveOutputDir(
          projectFolder,
          common.outputFolderName,
          common.settings.destination.existing === "newNumbered"
            ? "new"
            : common.settings.destination.existing
        )
        : projectFolder;
      const outputFolderName = common.settings.destination.mode === "subfolder"
        ? path.basename(outputPath)
        : common.settings.destination.mode === "direct"
          ? path.basename(projectFolder)
          : common.outputFolderName;
      const settings = common.settings.destination.mode === "download"
        ? common.settings
        : {
          ...common.settings,
          destination: {
            ...common.settings.destination,
            projectFolder,
            ...(common.settings.destination.mode === "subfolder"
              ? { outputFolderName: common.outputFolderName }
              : {})
          }
        };
      const job = store.createJob({
        ...(reportGroupId ? { reportGroupId } : {}),
        ...(reportGroupFinal ? { reportGroupFinal: true } : {}),
        settings,
        projectFolder,
        outputFolderName,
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
          job.finishedAt = Date.now();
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
      let publicEvent = event;
      if (job.settings.destination.mode === "download" && isRecord(event)) {
        const { outputPath: _ignored, ...withoutOutputPath } = event;
        publicEvent = withoutOutputPath;
      }
      response.write(`data: ${JSON.stringify(publicEvent)}\n\n`);
    };
    for (const item of job.items) {
      send({
        type: "item",
        id: item.id,
        status: item.status,
        ...(item.inputBytes === undefined ? {} : { inputBytes: item.inputBytes }),
        ...(item.outputBytes === undefined ? {} : { outputBytes: item.outputBytes }),
        ...(item.outputPath === undefined || job.settings.destination.mode === "download"
          ? {}
          : { outputPath: item.outputPath }),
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
          job.finishedAt = Date.now();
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

  app.get("/api/jobs/:id/files", async (request, response) => {
    try {
      const job = store.getJob(request.params.id!);
      const files = await getKnownJobFiles(job, store);
      response.json({
        files: files.map(({ id, name, size }) => ({ id, name, size }))
      });
    } catch (error) {
      sendError(response, 404, error instanceof Error ? error.message : "Job files are unavailable.");
    }
  });

  app.get("/api/jobs/:id/files/:fileName", async (request, response) => {
    try {
      const job = store.getJob(request.params.id!);
      const requestedName = request.params.fileName;
      if (
        typeof requestedName !== "string"
        || !requestedName
        || requestedName !== path.basename(requestedName)
        || requestedName.includes("\\")
      ) {
        sendError(response, 400, "A final output filename is required.");
        return;
      }
      const file = (await getKnownJobFiles(job, store))
        .find((candidate) => candidate.name === requestedName);
      if (!file) {
        sendError(response, 404, "File is not an output of this job.");
        return;
      }
      response.attachment(file.name);
      response.type("application/octet-stream");
      const fileStream = createReadStream(file.path);
      fileStream.once("error", (error) => {
        if (!response.headersSent) {
          sendError(response, 404, "Output file is unavailable.");
        } else {
          response.destroy(error);
        }
      });
      fileStream.pipe(response);
    } catch (error) {
      sendError(response, 404, error instanceof Error ? error.message : "Job files are unavailable.");
    }
  });

  const streamJobArchive = async (request: Request, response: Response): Promise<void> => {
    try {
      const jobId = request.params.id;
      if (typeof jobId !== "string") {
        sendError(response, 400, "Job ID is invalid.");
        return;
      }
      const job = store.getJob(jobId);
      const files = await getKnownJobFiles(job, store);
      response.status(200);
      response.set({
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="image-optimizer-${job.id}.zip"`
      });
      const archive = new ZipArchive({ zlib: { level: 9 } });
      archive.on("error", (error: Error) => response.destroy(error));
      archive.pipe(response);
      for (const file of files) {
        archive.file(file.path, { name: file.name });
      }
      await archive.finalize();
    } catch (error) {
      if (!response.headersSent) {
        sendError(response, 404, error instanceof Error ? error.message : "Job files are unavailable.");
      } else {
        response.destroy(error instanceof Error ? error : new Error(String(error)));
      }
    }
  };
  app.get("/api/jobs/:id/zip", streamJobArchive);
  app.get("/api/jobs/:id/archive", streamJobArchive);

  app.delete("/api/jobs/:id/files", async (request, response) => {
    try {
      const job = store.getJob(request.params.id!);
      const relatedJobs = job.reportGroupId && job.settings.destination.mode === "download"
        ? store.listJobs().filter((candidate) => candidate.reportGroupId === job.reportGroupId)
        : [job];
      if (relatedJobs.some((candidate) => candidate.status === "running")) {
        sendError(response, 409, "Cannot delete files while the job is running.");
        return;
      }
      const deleted = await removeKnownJobFiles(job, store);
      response.json({ deleted });
    } catch (error) {
      sendError(response, 400, error instanceof Error ? error.message : "Unable to delete job files.");
    }
  });

  app.delete("/api/jobs/:id", async (request, response) => {
    try {
      const job = store.getJob(request.params.id!);
      const relatedJobs = job.reportGroupId && job.settings.destination.mode === "download"
        ? store.listJobs().filter((candidate) => candidate.reportGroupId === job.reportGroupId)
        : [job];
      if (relatedJobs.some((candidate) => candidate.status === "running")) {
        sendError(response, 409, "Cannot delete a running job.");
        return;
      }
      await removeKnownJobFiles(job, store);
      for (const relatedJob of relatedJobs) {
        store.deleteJob(relatedJob.id);
      }
      response.json({ ok: true });
    } catch (error) {
      sendError(response, 400, error instanceof Error ? error.message : "Unable to delete job.");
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
      if (job.settings.destination.mode === "download") {
        sendError(response, 400, "Download destinations do not have an output folder to open.");
        return;
      }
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
