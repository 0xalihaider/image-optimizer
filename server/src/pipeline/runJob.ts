import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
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

export interface JobRecord {
  id: string;
  reportGroupId?: string;
  reportGroupFinal?: boolean;
  settings: JobSettings;
  items: JobRunItem[];
  projectFolder: string;
  outputFolderName: string;
  outputDirectory: string;
  status: JobStatus;
  events: EventEmitter;
  controller: AbortController;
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

async function writeReport(job: JobRecord): Promise<void> {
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
  const reportPath = path.join(job.outputDirectory, "report.json");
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
  job.controller = new AbortController();

  try {
    const resolvedOutputDirectory = await dependencies.resolveOutputDir(
      job.projectFolder,
      job.outputFolderName,
      job.settings.existingFolderBehavior
    );
    job.outputDirectory = resolvedOutputDirectory;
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
        const written = await dependencies.write(
          job.outputDirectory,
          outputName,
          processed.data,
          encodedFormat(processed.info.format),
          job.settings.filenamePattern,
          job.items.indexOf(item) + 1,
          job.settings.existingFolderBehavior === "overwrite"
        );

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
    const summary = makeSummary(job);
    job.events.emit("event", summary);
    job.events.emit("summary", summary);
    return job;
  } catch (error) {
    job.status = "failed";
    job.error = getErrorMessage(error);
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
      controller: new AbortController()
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
