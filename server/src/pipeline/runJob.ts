import { EventEmitter } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import pLimit from "p-limit";
import {
  JobSettingsSchema,
  type JobSettings
} from "@image-optimizer/shared";
import { downloadImage } from "./download.js";
import { processImage } from "./process.js";
import { writeImage, type EncodedImageFormat } from "./write.js";
import { resolveOutputDir } from "../utils/resolveOutputDir.js";

export type JobSource =
  | { type: "url"; url: string }
  | { type: "buffer"; buffer: Buffer; name: string };

export interface JobInputItem {
  id: string;
  source: JobSource;
}

export type JobItemStatus =
  | "queued"
  | "downloading"
  | "processing"
  | "done"
  | "failed"
  | "skipped";

export interface JobRunItem {
  id: string;
  source: string;
  status: JobItemStatus;
  inputBytes?: number;
  outputBytes?: number;
  outputPath?: string;
  warnings: string[];
  error?: string;
  buffer?: Buffer;
}

export interface JobItemEvent {
  type: "item";
  id: string;
  status: JobItemStatus;
  inputBytes?: number;
  outputBytes?: number;
  outputPath?: string;
  warnings?: string[];
  error?: string;
}

export interface JobSummaryEvent {
  type: "summary";
  succeeded: number;
  failed: number;
  skipped: number;
  inputBytes: number;
  outputBytes: number;
  savedPercent: number;
}

export interface JobCancelledEvent {
  type: "cancelled";
}

export type JobEvent = JobItemEvent | JobSummaryEvent | JobCancelledEvent;

export type JobStatus = "queued" | "running" | "completed" | "cancelled" | "failed";

export const DOWNLOAD_OUTPUT_ROOT = path.resolve(
  path.join(tmpdir(), "image-tool")
);

export function getDownloadGroupDirectory(reportGroupId: string): string {
  const groupKey = createHash("sha256").update(reportGroupId).digest("hex");
  return path.join(DOWNLOAD_OUTPUT_ROOT, `group-${groupKey}`);
}

export interface JobRecord {
  id: string;
  reportGroupId?: string;
  reportGroupFinal?: boolean;
  settings: JobSettings;
  items: JobRunItem[];
  projectFolder: string;
  outputFolderName: string;
  outputDirectory: string;
  reportPath?: string;
  status: JobStatus;
  events: EventEmitter;
  controller: AbortController;
  createdAt: number;
  finishedAt?: number;
  completion?: Promise<JobRecord>;
  error?: string;
}

export interface CreateJobInput {
  id?: string;
  reportGroupId?: string;
  reportGroupFinal?: boolean;
  settings: JobSettings;
  items: JobInputItem[];
  projectFolder: string;
  outputFolderName: string;
}

export interface RunJobDependencies {
  download: typeof downloadImage;
  process: typeof processImage;
  write: typeof writeImage;
  resolveOutputDir: typeof resolveOutputDir;
}

type JobSourceInfo =
  | { type: "url"; url: string }
  | { type: "buffer"; name: string };

export interface ReportSeedItem {
  id: string;
  input: string;
  inputBytes?: number;
  outputBytes?: number;
  outputFile?: string;
  status: "done" | "failed" | "skipped";
  warnings?: string[];
  error?: string;
}

const defaultDependencies: RunJobDependencies = {
  download: downloadImage,
  process: processImage,
  write: writeImage,
  resolveOutputDir
};

let nextJobNumber = 1;
const groupedReports = new Map<string, Map<string, {
  id: string;
  input: string;
  outputFile: string | null;
  inputBytes: number | null;
  outputBytes: number | null;
  status: JobItemStatus;
  warnings: string[];
  error: string | null;
}>>();
const groupedReportUpdatedAt = new Map<string, number>();

export function registerReportSeedItems(
  reportGroupId: string,
  seedItems: ReportSeedItem[]
): void {
  let groupedItems = groupedReports.get(reportGroupId);
  if (!groupedItems) {
    groupedItems = new Map();
    groupedReports.set(reportGroupId, groupedItems);
  }
  for (const item of seedItems) {
    groupedItems.set(item.id, {
      id: item.id,
      input: item.input,
      outputFile: item.outputFile ?? null,
      inputBytes: item.inputBytes ?? null,
      outputBytes: item.outputBytes ?? null,
      status: item.status,
      warnings: item.warnings ?? [],
      error: item.error ?? null
    });
  }
  groupedReportUpdatedAt.set(reportGroupId, Date.now());
}

export function pruneGroupedReports(ttlMs: number, now = Date.now()): void {
  for (const [reportGroupId, updatedAt] of groupedReportUpdatedAt) {
    if (now - updatedAt >= ttlMs) {
      groupedReportUpdatedAt.delete(reportGroupId);
      groupedReports.delete(reportGroupId);
    }
  }
}

function sourceLabel(source: JobSource): string {
  return source.type === "url" ? source.url : source.name;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emitItem(job: JobRecord, item: JobRunItem): void {
  const event: JobItemEvent = {
    type: "item",
    id: item.id,
    status: item.status,
    ...(item.inputBytes === undefined ? {} : { inputBytes: item.inputBytes }),
    ...(item.outputBytes === undefined ? {} : { outputBytes: item.outputBytes }),
    ...(item.outputPath === undefined ? {} : { outputPath: item.outputPath }),
    ...(item.warnings.length === 0 ? {} : { warnings: [...item.warnings] }),
    ...(item.error === undefined ? {} : { error: item.error })
  };
  job.events.emit("event", event);
  job.events.emit("item", event);
}

function setStatus(
  job: JobRecord,
  item: JobRunItem,
  status: JobItemStatus
): void {
  item.status = status;
  emitItem(job, item);
}

function makeSummary(job: JobRecord): JobSummaryEvent {
  const succeeded = job.items.filter((item) => item.status === "done").length;
  const failed = job.items.filter((item) => item.status === "failed").length;
  const skipped = job.items.filter((item) => item.status === "skipped").length;
  const inputBytes = job.items.reduce((total, item) => total + (item.inputBytes ?? 0), 0);
  const outputBytes = job.items.reduce((total, item) => total + (item.outputBytes ?? 0), 0);

  return {
    type: "summary",
    succeeded,
    failed,
    skipped,
    inputBytes,
    outputBytes,
    savedPercent: inputBytes === 0
      ? 0
      : Math.round(((inputBytes - outputBytes) / inputBytes) * 100)
  };
}

function isWithinOrEqual(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (
    relative !== ".."
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  );
}

export async function assertSafeDirectDirectory(directory: string): Promise<string> {
  const canonicalDirectory = await realpath(directory);
  const filesystemRoot = path.parse(canonicalDirectory).root;
  const systemDirectories = process.platform === "win32"
    ? [
      process.env.SystemRoot ?? "C:\\Windows",
      process.env.ProgramFiles ?? "C:\\Program Files",
      process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)"
    ]
    : ["/bin", "/boot", "/dev", "/etc", "/lib", "/proc", "/root", "/run", "/sbin", "/sys", "/usr", "/var"];
  const protectedDirectories = systemDirectories;
  if (
    canonicalDirectory === filesystemRoot
    || canonicalDirectory === path.resolve(homedir())
    || (process.platform !== "win32" && ["/home", "/Users"].includes(canonicalDirectory))
    || protectedDirectories.some((directory) => {
    const resolved = path.resolve(directory);
    return isWithinOrEqual(canonicalDirectory, resolved);
    })
  ) {
    throw new Error("Direct output is not allowed in a system or home directory.");
  }
  return canonicalDirectory;
}

async function writeReport(job: JobRecord): Promise<void> {
  const destination = job.settings.destination;
  if (
    destination.mode === "download"
    || (destination.mode === "direct" && !destination.writeReport)
  ) {
    if (job.reportGroupId && (job.reportGroupFinal || job.status === "cancelled")) {
      groupedReports.delete(job.reportGroupId);
      groupedReportUpdatedAt.delete(job.reportGroupId);
    }
    return;
  }
  const currentItems = job.items.map((item) => ({
    id: item.id,
    input: item.source,
    outputFile: item.outputPath ? path.basename(item.outputPath) : null,
    inputBytes: item.inputBytes ?? null,
    outputBytes: item.outputBytes ?? null,
    status: item.status,
    warnings: item.warnings,
    error: item.error ?? null
  }));
  let items = currentItems;
  if (job.reportGroupId) {
    let groupedItems = groupedReports.get(job.reportGroupId);
    if (!groupedItems) {
      groupedItems = new Map();
      groupedReports.set(job.reportGroupId, groupedItems);
    }
    for (const item of currentItems) {
      groupedItems.set(item.id, item);
    }
    groupedReportUpdatedAt.set(job.reportGroupId, Date.now());
    items = [...groupedItems.values()];
  }
  const processedItems = items.filter((item) => item.status !== "skipped");
  const inputBytes = processedItems.reduce((sum, item) => sum + (item.inputBytes ?? 0), 0);
  const outputBytes = processedItems.reduce((sum, item) => sum + (item.outputBytes ?? 0), 0);
  const report = {
    jobId: job.reportGroupId ?? job.id,
    status: job.status,
    items: items.map((item) => ({
      input: item.input,
      outputFile: item.outputFile,
      inputBytes: item.inputBytes,
      outputBytes: item.outputBytes,
      status: item.status,
      warnings: item.warnings,
      error: item.error,
      id: item.id
    })),
    summary: {
      succeeded: items.filter((item) => item.status === "done").length,
      failed: items.filter((item) => item.status === "failed").length,
      skipped: items.filter((item) => item.status === "skipped").length,
      inputBytes,
      outputBytes,
      savedPercent: inputBytes === 0
        ? 0
        : Math.round(((inputBytes - outputBytes) / inputBytes) * 100)
    }
  };
  const reportPath = path.join(
    job.outputDirectory,
    destination.mode === "direct"
      ? `report-${job.id}-${randomUUID()}.json`
      : "report.json"
  );
  job.reportPath = reportPath;
  const temporaryPath = path.join(
    job.outputDirectory,
    `.report-${job.id}-${randomUUID()}.tmp`
  );
  try {
    await writeFile(temporaryPath, `${JSON.stringify(report, null, 2)}\n`, {
      flag: "wx"
    });
    await rename(temporaryPath, reportPath);
    if (job.reportGroupId && (job.reportGroupFinal || job.status === "cancelled")) {
      groupedReports.delete(job.reportGroupId);
      groupedReportUpdatedAt.delete(job.reportGroupId);
    }
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

function encodedFormat(format: string): EncodedImageFormat {
  if (format === "avif" || format === "webp" || format === "jpeg" || format === "png") {
    return format;
  }
  throw new Error(`Unsupported output format: ${format}`);
}

function releaseBuffer(item: JobRunItem): void {
  item.buffer = undefined;
}

export async function runJob(
  job: JobRecord,
  dependencies: RunJobDependencies = defaultDependencies
): Promise<JobRecord> {
  if (job.status === "running") {
    throw new Error(`Job ${job.id} is already running.`);
  }
  if (!job.items.some((item) => item.status === "queued")) {
    throw new Error(`Job ${job.id} has no queued items to run.`);
  }
  job.status = "running";
  job.error = undefined;
  job.finishedAt = undefined;
  job.controller = new AbortController();

  try {
    const destination = job.settings.destination;
    const outputDirectory = destination.mode === "subfolder"
      ? await dependencies.resolveOutputDir(
        job.projectFolder,
        job.outputFolderName,
        destination.existing === "newNumbered" ? "new" : destination.existing
      )
      : destination.mode === "direct"
        ? await assertSafeDirectDirectory(job.projectFolder)
        : job.reportGroupId
          ? getDownloadGroupDirectory(job.reportGroupId)
          : path.join(DOWNLOAD_OUTPUT_ROOT, randomUUID());
    job.outputDirectory = outputDirectory;
    await mkdir(job.outputDirectory, { recursive: true });

    const downloadLimit = pLimit(4);
    const processLimit = pLimit(2);
    const activeItemLimit = pLimit(4);
    const queuedItems = job.items.filter((item) => item.status === "queued");

    await Promise.all(queuedItems.map((item) => activeItemLimit(async () => {
      if (job.controller.signal.aborted) {
        setStatus(job, item, "skipped");
        releaseBuffer(item);
        return;
      }

      item.error = undefined;
      item.outputBytes = undefined;
      item.outputPath = undefined;
      item.warnings = [];
      item.inputBytes = item.buffer?.byteLength;

      try {
        let input: Buffer;
        if (item.buffer) {
          setStatus(job, item, "downloading");
          input = item.buffer;
          item.inputBytes = input.byteLength;
          setStatus(job, item, "processing");
        } else {
          const matchingInput = jobInputById.get(job)?.get(item.id);
          if (!matchingInput) {
            throw new Error("Job input is missing.");
          }
          if (matchingInput.type === "url") {
            setStatus(job, item, "downloading");
            input = await downloadLimit(() =>
              dependencies.download(matchingInput.url!, {
                signal: job.controller.signal
              })
            );
            item.inputBytes = input.byteLength;
          } else {
            throw new Error("Local input buffer is no longer available.");
          }
        }

        if (job.controller.signal.aborted) {
          setStatus(job, item, "skipped");
          releaseBuffer(item);
          return;
        }

        if (item.status === "downloading") {
          setStatus(job, item, "processing");
        }

        const processed = await processLimit(() => {
          if (job.controller.signal.aborted) {
            throw job.controller.signal.reason ?? new Error("Job cancelled");
          }
          return dependencies.process(input, job.settings);
        });
        if (job.controller.signal.aborted) {
          setStatus(job, item, "skipped");
          releaseBuffer(item);
          return;
        }

        const inputSource = jobInputById.get(job)?.get(item.id);
        if (!inputSource) {
          throw new Error("Job input is missing.");
        }
        const outputName = inputSource.type === "url"
          ? new URL(inputSource.url!).pathname
          : inputSource.name!;
        const conflictBehavior = destination.mode === "direct"
          ? destination.existing
          : destination.mode === "subfolder"
            ? destination.existing === "overwrite" ? "overwrite" : "rename"
            : "rename";
        const written = await dependencies.write(
          job.outputDirectory,
          outputName,
          processed.data,
          encodedFormat(processed.info.format),
          job.settings.filenamePattern,
          job.items.indexOf(item) + 1,
          conflictBehavior
        );

        if (written.skipped) {
          item.error = "A file with this name already exists.";
          setStatus(job, item, "skipped");
          releaseBuffer(item);
          return;
        }
        item.outputBytes = processed.info.bytes;
        item.outputPath = written.outputPath;
        item.warnings = processed.warnings;
        setStatus(job, item, "done");
        releaseBuffer(item);
      } catch (error) {
        if (job.controller.signal.aborted) {
          setStatus(job, item, "skipped");
          releaseBuffer(item);
          return;
        }

        item.error = getErrorMessage(error);
        setStatus(job, item, "failed");
      }
    })));

    if (job.controller.signal.aborted) {
      for (const item of job.items) {
        if (item.status === "queued" || item.status === "downloading") {
          setStatus(job, item, "skipped");
          releaseBuffer(item);
        }
      }
      job.status = "cancelled";
      job.events.emit("event", { type: "cancelled" } satisfies JobCancelledEvent);
    } else {
      job.status = "completed";
    }

    await writeReport(job);
    job.finishedAt = Date.now();
    const summary = makeSummary(job);
    job.events.emit("event", summary);
    job.events.emit("summary", summary);
    return job;
  } catch (error) {
    job.status = "failed";
    job.error = getErrorMessage(error);
    job.finishedAt = Date.now();
    if (job.reportGroupId && job.reportGroupFinal) {
      groupedReports.delete(job.reportGroupId);
      groupedReportUpdatedAt.delete(job.reportGroupId);
    }
    throw error;
  }
}

const jobInputById = new WeakMap<JobRecord, Map<string, JobSourceInfo>>();

export class JobStore {
  private readonly jobs = new Map<string, JobRecord>();

  createJob(input: CreateJobInput): JobRecord {
    const settings = JobSettingsSchema.parse(input.settings);
    if (input.items.length === 0) {
      throw new Error("A job must contain at least one item.");
    }
    const ids = new Set<string>();
    for (const item of input.items) {
      if (!item.id.trim() || ids.has(item.id)) {
        throw new Error(`Job item id must be unique and non-empty: ${item.id}`);
      }
      ids.add(item.id);
      if (item.source.type === "buffer" && !Buffer.isBuffer(item.source.buffer)) {
        throw new Error(`Local input for item ${item.id} must be a Buffer.`);
      }
      if (item.source.type === "url" && !item.source.url.trim()) {
        throw new Error(`URL input for item ${item.id} must not be empty.`);
      }
    }

    const id = input.id ?? `job-${nextJobNumber++}`;
    if (this.jobs.has(id)) {
      throw new Error(`Job ${id} already exists.`);
    }
    const job: JobRecord = {
      id,
      ...(input.reportGroupId ? { reportGroupId: input.reportGroupId } : {}),
      ...(input.reportGroupFinal ? { reportGroupFinal: true } : {}),
      settings,
      items: input.items.map((item) => ({
        id: item.id,
        source: sourceLabel(item.source),
        status: "queued",
        warnings: [],
        ...(item.source.type === "buffer" ? { buffer: item.source.buffer } : {})
      })),
      projectFolder: input.projectFolder,
      outputFolderName: input.outputFolderName,
      outputDirectory: "",
      status: "queued",
      events: new EventEmitter(),
      controller: new AbortController(),
      createdAt: Date.now()
    };
    jobInputById.set(
      job,
      new Map(input.items.map((item) => [
        item.id,
        item.source.type === "url"
          ? { type: "url" as const, url: item.source.url }
          : { type: "buffer" as const, name: item.source.name }
      ]))
    );
    this.jobs.set(id, job);
    return job;
  }

  getJob(id: string): JobRecord {
    const job = this.jobs.get(id);
    if (!job) {
      throw new Error(`Job ${id} was not found.`);
    }
    return job;
  }

  listJobs(): JobRecord[] {
    return [...this.jobs.values()];
  }

  deleteJob(id: string): JobRecord {
    const job = this.getJob(id);
    if (job.status === "running") {
      throw new Error(`Job ${id} is still running.`);
    }
    this.jobs.delete(id);
    return job;
  }

  pruneExpired(ttlMs: number, now = Date.now()): JobRecord[] {
    const expired: JobRecord[] = [];
    const grouped = new Map<string, JobRecord[]>();
    for (const job of this.jobs.values()) {
      if (job.reportGroupId) {
        const groupJobs = grouped.get(job.reportGroupId) ?? [];
        groupJobs.push(job);
        grouped.set(job.reportGroupId, groupJobs);
      }
    }

    for (const [id, job] of this.jobs) {
      if (job.reportGroupId) {
        continue;
      }
      const completedAt = job.finishedAt;
      if (
        job.status !== "running"
        && completedAt !== undefined
        && now - completedAt >= ttlMs
      ) {
        this.jobs.delete(id);
        expired.push(job);
      }
    }

    for (const [groupId, groupJobs] of grouped) {
      if (groupJobs.some((job) => job.status === "running" || job.finishedAt === undefined)) {
        continue;
      }
      const lastFinishedAt = Math.max(...groupJobs.map((job) => job.finishedAt!));
      if (now - lastFinishedAt < ttlMs) {
        continue;
      }
      for (const job of groupJobs) {
        this.jobs.delete(job.id);
        expired.push(job);
      }
      grouped.delete(groupId);
    }
    return expired;
  }

  startJob(
    id: string,
    dependencies: RunJobDependencies = defaultDependencies
  ): Promise<JobRecord> {
    const job = this.getJob(id);
    if (job.completion && job.status === "running") {
      return job.completion;
    }
    if (job.status !== "queued") {
      throw new Error(`Job ${id} is not queued.`);
    }
    job.completion = runJob(job, dependencies);
    return job.completion;
  }

  cancelJob(id: string): void {
    const job = this.getJob(id);
    if (job.status !== "running") {
      throw new Error(`Job ${id} is not running.`);
    }
    job.controller.abort(new Error("Job cancelled"));
  }

  retryFailed(
    id: string,
    dependencies: RunJobDependencies = defaultDependencies
  ): Promise<JobRecord> {
    const job = this.getJob(id);
    if (job.status !== "completed" && job.status !== "cancelled") {
      throw new Error(`Job ${id} is not finished.`);
    }
    const failedItems = job.items.filter((item) => item.status === "failed");
    if (failedItems.length === 0) {
      throw new Error(`Job ${id} has no failed items to retry.`);
    }
    for (const item of failedItems) {
      item.status = "queued";
      item.error = undefined;
      item.outputBytes = undefined;
      item.outputPath = undefined;
      item.warnings = [];
      emitItem(job, item);
    }
    job.completion = runJob(job, dependencies);
    return job.completion;
  }
}
