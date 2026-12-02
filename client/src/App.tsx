import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { inspectLocalFile, MAX_LOCAL_FILE_BYTES } from "./localFiles";

type OutputFormat = "avif" | "webp" | "jpeg" | "png" | "original";
type FitMode = "inside" | "cover" | "contain";
type ExistingFolderBehavior = "overwrite" | "merge" | "new";
type ItemStatus =
  | "queued"
  | "downloading"
  | "processing"
  | "done"
  | "failed"
  | "skipped"
  | "invalid"
  | "duplicate";

interface Settings {
  format: OutputFormat;
  width: string;
  height: string;
  fit: FitMode;
  quality: number;
  allowUpscale: boolean;
  background: string;
  filenamePattern: "original" | "numbered";
  filenamePrefix: string;
  existingFolderBehavior: ExistingFolderBehavior;
}

interface UrlRow {
  id: string;
  value: string;
  status: ItemStatus;
  file?: File;
  size?: number;
  detail?: string;
  serverStatus?: ItemStatus;
  inputBytes?: number;
  outputBytes?: number;
  outputPath?: string;
  error?: string;
}

interface Summary {
  succeeded: number;
  failed: number;
  skipped: number;
  inputBytes: number;
  outputBytes: number;
  savedPercent: number;
}

interface PathValidation {
  status: "idle" | "checking" | "valid" | "invalid";
  outputPath?: string;
  error?: string;
}

const SETTINGS_KEY = "image-optimizer.settings";
const RECENT_PATHS_KEY = "image-optimizer.recent-projects";
const EMPTY_SETTINGS: Settings = {
  format: "webp",
  width: "",
  height: "",
  fit: "inside",
  quality: 80,
  allowUpscale: false,
  background: "#ffffff",
  filenamePattern: "original",
  filenamePrefix: "",
  existingFolderBehavior: "merge"
};
const DEFAULT_URLS = "";
const UPLOAD_BATCH_SIZE = 2;

function readStorage<T>(key: string, fallback: T): T {
  try {
    const stored = localStorage.getItem(key);
    return stored ? (JSON.parse(stored) as T) : fallback;
  } catch {
    return fallback;
  }
}

function parseUrls(value: string): UrlRow[] {
  let candidates: string[];
  let jsonInput = false;
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) {
      jsonInput = true;
      candidates = parsed.map((entry) => typeof entry === "string" ? entry : String(entry));
    } else {
      candidates = value.split(/\r?\n/);
    }
  } catch {
    candidates = value.split(/\r?\n/);
  }

  const seen = new Set<string>();
  const rows: UrlRow[] = [];
  candidates.forEach((candidate, index) => {
    const trimmed = candidate.trim();
    if (!trimmed) return;

    let status: ItemStatus = "queued";
    let detail: string | undefined;
    try {
      const url = new URL(trimmed);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        status = "invalid";
        detail = "Only http:// and https:// links are supported.";
      }
    } catch {
      status = "invalid";
      detail = "This is not a valid URL.";
    }
    if (status === "queued" && seen.has(trimmed)) {
      status = "duplicate";
      detail = "Exact duplicate link.";
    }
    if (status === "queued") seen.add(trimmed);
    rows.push({
      id: jsonInput ? `json-${index}` : `line-${index}`,
      value: trimmed,
      status,
      detail
    });
  });
  return rows;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unitIndex]}`;
}

function toSettingsPayload(settings: Settings) {
  return {
    format: settings.format,
    ...(settings.width ? { width: Number(settings.width) } : {}),
    ...(settings.height ? { height: Number(settings.height) } : {}),
    fit: settings.fit,
    quality: settings.quality,
    allowUpscale: settings.allowUpscale,
    background: settings.background,
    filenamePattern: settings.filenamePattern === "original"
      ? "original"
      : {
          type: "numbered",
          prefix: settings.filenamePrefix.trim()
        },
    existingFolderBehavior: settings.existingFolderBehavior
  };
}

async function responseError(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json();
    if (
      typeof body === "object"
      && body !== null
      && "error" in body
      && typeof body.error === "string"
    ) {
      return body.error;
    }
  } catch {
    // Use the status below when the server does not return JSON.
  }
  return `Request failed (${response.status}).`;
}

export function App() {
  const [connected, setConnected] = useState<boolean | null>(null);
  const [mode, setMode] = useState<"urls" | "local">("urls");
  const [projectFolder, setProjectFolder] = useState("");
  const [outputFolderName, setOutputFolderName] = useState("optimized-images");
  const [settings, setSettings] = useState<Settings>(() =>
    ({ ...EMPTY_SETTINGS, ...readStorage<Partial<Settings>>(SETTINGS_KEY, {}) })
  );
  const [recentPaths, setRecentPaths] = useState<string[]>(() =>
    readStorage<string[]>(RECENT_PATHS_KEY, [])
  );
  const [urlText, setUrlText] = useState(DEFAULT_URLS);
  const rows = useMemo(() => parseUrls(urlText), [urlText]);
  const [localRows, setLocalRows] = useState<UrlRow[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [pathValidation, setPathValidation] = useState<PathValidation>({ status: "idle" });
  const [pathTouched, setPathTouched] = useState(false);
  const [running, setRunning] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [jobRows, setJobRows] = useState<UrlRow[]>([]);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [requestError, setRequestError] = useState("");
  const eventSourceRef = useRef<EventSource | null>(null);
  const validationRef = useRef<AbortController | null>(null);
  const cancelRequestedRef = useRef(false);
  const activeJobIdRef = useRef<string | null>(null);
  const activeModeRef = useRef<"urls" | "local">("urls");
  const lastJobModeRef = useRef<"urls" | "local">("urls");
  const localReportGroupRef = useRef<string | null>(null);
  activeModeRef.current = mode;
  const inputRows = mode === "local" ? localRows : rows;

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/health", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Server health check failed.");
        const health: unknown = await response.json();
        setConnected(
          typeof health === "object"
          && health !== null
          && "ok" in health
          && health.ok === true
        );
      })
      .catch(() => {
        if (!controller.signal.aborted) setConnected(false);
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  }, [settings]);

  useEffect(() => {
    localStorage.setItem(RECENT_PATHS_KEY, JSON.stringify(recentPaths.slice(0, 8)));
  }, [recentPaths]);

  useEffect(() => {
    if (!projectFolder.trim() || !outputFolderName.trim()) {
      validationRef.current?.abort();
      setPathValidation({ status: "idle" });
      return;
    }
    validationRef.current?.abort();
    const controller = new AbortController();
    validationRef.current = controller;
    setPathValidation({ status: "checking" });
    const timer = window.setTimeout(() => {
      fetch("/api/validate-paths", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectFolder,
          outputFolderName,
          existingFolderBehavior: settings.existingFolderBehavior
        }),
        signal: controller.signal
      })
        .then(async (response) => {
          if (!response.ok) throw new Error(await responseError(response));
          const result = await response.json() as { outputPath: string };
          setPathValidation({ status: "valid", outputPath: result.outputPath });
          setRecentPaths((previous) => [
            projectFolder,
            ...previous.filter((folder) => folder !== projectFolder)
          ].slice(0, 8));
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted) {
            setPathValidation({
              status: "invalid",
              error: error instanceof Error ? error.message : "Path validation failed."
            });
          }
        });
    }, 350);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [projectFolder, outputFolderName, settings.existingFolderBehavior]);

  useEffect(() => () => {
    eventSourceRef.current?.close();
    validationRef.current?.abort();
  }, []);

  const connectToJob = useCallback((
    id: string,
    rowIds?: string[],
    onItem?: (rowId: string, patch: Partial<UrlRow>) => void,
    updateFinalSummary = true
  ): Promise<Summary> => new Promise((resolve, reject) => {
    eventSourceRef.current?.close();
    const source = new EventSource(`/api/jobs/${encodeURIComponent(id)}/events`);
    eventSourceRef.current = source;
    let settled = false;
    const finish = (summary: Summary) => {
      if (settled) return;
      settled = true;
      resolve(summary);
      source.close();
    };
    source.onmessage = (message) => {
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(message.data) as Record<string, unknown>;
      } catch {
        const error = new Error("Received an unreadable progress event from the server.");
        setRequestError(error.message);
        if (!settled) {
          settled = true;
          reject(error);
        }
        return;
      }

      if (event.type === "item" && typeof event.id === "string") {
        const rowId = rowIds?.[Number(event.id) - 1] ?? event.id;
        const patch: Partial<UrlRow> = {
          serverStatus: typeof event.status === "string"
            ? event.status as ItemStatus
            : undefined,
          inputBytes: typeof event.inputBytes === "number" ? event.inputBytes : undefined,
          outputBytes: typeof event.outputBytes === "number" ? event.outputBytes : undefined,
          outputPath: typeof event.outputPath === "string" ? event.outputPath : undefined,
          error: typeof event.error === "string" ? event.error : undefined
        };
        onItem?.(rowId, patch);
        setJobRows((previous) => {
          const current = previous.find((row) => row.id === rowId);
          const next: UrlRow = {
            id: rowId,
            value: current?.value ?? rowId,
            status: current?.status ?? "queued",
            ...(current?.file ? { file: current.file } : {}),
            ...(current?.size === undefined ? {} : { size: current.size }),
            ...(current?.detail ? { detail: current.detail } : {}),
            serverStatus: patch.serverStatus ?? current?.serverStatus,
            inputBytes: patch.inputBytes ?? current?.inputBytes,
            outputBytes: patch.outputBytes ?? current?.outputBytes,
            outputPath: patch.outputPath ?? current?.outputPath,
            error: patch.error
          };
          return current
            ? previous.map((row) => row.id === rowId ? next : row)
            : [...previous, next];
        });
      }

      if (event.type === "summary") {
        const nextSummary: Summary = {
          succeeded: Number(event.succeeded ?? 0),
          failed: Number(event.failed ?? 0),
          skipped: Number(event.skipped ?? 0),
          inputBytes: Number(event.inputBytes ?? 0),
          outputBytes: Number(event.outputBytes ?? 0),
          savedPercent: Number(event.savedPercent ?? 0)
        };
        if (updateFinalSummary) {
          setSummary(nextSummary);
          setRunning(false);
        }
        finish(nextSummary);
      }
      if (event.type === "cancelled") {
        if (updateFinalSummary) setRunning(false);
      }
      if (event.type === "error" && typeof event.error === "string") {
        setRequestError(event.error);
        if (updateFinalSummary) setRunning(false);
        if (!settled) {
          settled = true;
          reject(new Error(event.error));
        }
      }
    };
    source.onerror = () => {
      if (!settled && source.readyState === EventSource.CLOSED) {
        const error = new Error("Progress connection closed before the job finished.");
        setRequestError(error.message);
        if (updateFinalSummary) setRunning(false);
        if (!settled) {
          settled = true;
          reject(error);
        }
      }
    };
  }), []);

  const inputProblem = inputRows.filter((row) => row.status === "queued").length === 0
    ? mode === "local"
      ? "Add at least one readable image file."
      : "Add at least one valid image URL."
    : mode === "urls"
      && rows.some((row) => row.status === "invalid" || row.status === "duplicate")
      ? "Remove or correct invalid and duplicate links before generating."
      : "";
  const dimensionProblem = [settings.width, settings.height].some((value) =>
    value !== "" && (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 100_000)
  ) ? "Width and height must be whole numbers between 1 and 100,000 pixels." : "";
  const prefixProblem = settings.filenamePattern === "numbered"
    && !settings.filenamePrefix.trim()
    ? "Enter a filename prefix for numbered filenames."
    : "";
  const disabledReason = connected === false
    ? "The local server is offline."
    : pathValidation.status === "checking"
      ? "Waiting for folder validation."
      : pathValidation.status !== "valid"
        ? pathValidation.error || "Choose a valid, writable project folder."
        : inputProblem || dimensionProblem || prefixProblem;
  const canGenerate = !running
    && !submitting
    && connected === true
    && pathValidation.status === "valid"
    && !inputProblem
    && !dimensionProblem
    && !prefixProblem;

  function updateSettings(update: Partial<Settings>) {
    setSettings((current) => ({ ...current, ...update }));
  }

  function changeFormat(format: OutputFormat) {
    const defaultQuality = format === "avif" ? 60 : format === "png" ? 100 : 80;
    updateSettings({ format, quality: defaultQuality });
  }

  async function addLocalFiles(fileList: FileList | File[]) {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    const inspected = await Promise.all(files.map(async (file): Promise<UrlRow> => {
      const id = crypto.randomUUID();
      const check = await inspectLocalFile(file);
      return {
        id,
        value: file.name,
        file,
        size: file.size,
        status: check.valid ? "queued" : "skipped",
        ...(check.error ? { detail: check.error } : {})
      };
    }));

    setLocalRows((previous) => {
      const available = Math.max(0, 200 - previous.length);
      const accepted = inspected.slice(0, available);
      const overflow = inspected.slice(available).map((row) => ({
        ...row,
        status: "skipped" as const,
        detail: "The maximum batch size is 200 files."
      }));
      return [...previous, ...accepted, ...overflow];
    });
  }

  function removeRow(rowId: string) {
    if (mode === "local") {
      setLocalRows((previous) => previous.filter((row) => row.id !== rowId));
      return;
    }
    const selected = rows.find((row) => row.id === rowId);
    if (!selected) return;
    let nextText: string;
    try {
      const parsed: unknown = JSON.parse(urlText);
      if (Array.isArray(parsed)) {
        const index = Number(rowId.replace("json-", ""));
        nextText = JSON.stringify(parsed.filter((_entry, entryIndex) => entryIndex !== index), null, 2);
      } else {
        const index = Number(rowId.replace("line-", ""));
        nextText = urlText
          .split(/\r?\n/)
          .filter((_entry, entryIndex) => entryIndex !== index)
          .join("\n");
      }
    } catch {
      const index = Number(rowId.replace("line-", ""));
      nextText = urlText
        .split(/\r?\n/)
        .filter((_entry, entryIndex) => entryIndex !== index)
        .join("\n");
    }
    setUrlText(nextText);
  }

  function attachJobEvents(id: string) {
    setJobId(id);
    activeJobIdRef.current = id;
    setRunning(true);
    setRequestError("");
    setSummary(null);
    void connectToJob(id).catch(() => undefined);
  }

  async function runLocalFiles(items: UrlRow[], allRows: UrlRow[] = items) {
    cancelRequestedRef.current = false;
    activeModeRef.current = "local";
    lastJobModeRef.current = "local";
    localReportGroupRef.current ??= crypto.randomUUID();
    let rowsForRun = allRows.map((row) => ({ ...row }));
    setJobRows(rowsForRun);
    setSummary(null);
    setRequestError("");
    setRunning(true);
    setSubmitting(true);

    try {
      let uploadFolderName = outputFolderName;
      let behavior = settings.existingFolderBehavior;
      const selectedIds = new Set(items.map((row) => row.id));
      const filesToRun = rowsForRun.filter((row) =>
        selectedIds.has(row.id) && row.status === "queued" && row.file
      );
      for (let offset = 0; offset < filesToRun.length; offset += UPLOAD_BATCH_SIZE) {
        if (cancelRequestedRef.current) break;
        const batch = filesToRun.slice(offset, offset + UPLOAD_BATCH_SIZE);
        const formData = new FormData();
        formData.set("projectFolder", projectFolder);
        formData.set("outputFolderName", uploadFolderName);
        formData.set("reportGroupId", localReportGroupRef.current);
        formData.set("itemIds", JSON.stringify(batch.map((row) => row.id)));
        formData.set(
          "reportGroupFinal",
          String(offset + batch.length >= filesToRun.length)
        );
        formData.set("reportSeedItems", JSON.stringify(rowsForRun.flatMap((row) => {
          const status = row.serverStatus === "done" ? "done" : row.status === "skipped" ? "skipped" : null;
          if (!status) return [];
          const outputFile = row.outputPath?.split(/[\\/]+/).at(-1);
          return [{
            id: row.id,
            input: row.value,
            status,
            ...((row.inputBytes ?? row.size) === undefined
              ? {}
              : { inputBytes: row.inputBytes ?? row.size }),
            ...(row.outputBytes === undefined ? {} : { outputBytes: row.outputBytes }),
            ...(outputFile ? { outputFile } : {}),
            ...((row.error ?? row.detail) ? { error: row.error ?? row.detail } : {})
          }];
        })));
        formData.set("settings", JSON.stringify({
          ...toSettingsPayload(settings),
          existingFolderBehavior: behavior
        }));
        for (const row of batch) {
          formData.append("images", row.file!, row.file!.name);
        }

        const response = await fetch("/api/jobs", {
          method: "POST",
          body: formData
        });
        if (!response.ok) {
          const error = await responseError(response);
          rowsForRun = rowsForRun.map((row) => batch.some((entry) => entry.id === row.id)
            ? { ...row, serverStatus: "failed", error }
            : row);
          setJobRows([...rowsForRun]);
          continue;
        }

        const result = await response.json() as { jobId: string };
        setJobId(result.jobId);
        activeJobIdRef.current = result.jobId;
        if (cancelRequestedRef.current) {
          await fetch(`/api/jobs/${encodeURIComponent(result.jobId)}/cancel`, {
            method: "POST"
          });
        }
        await connectToJob(
          result.jobId,
          batch.map((row) => row.id),
          (rowId, patch) => {
            rowsForRun = rowsForRun.map((row) =>
              row.id === rowId ? { ...row, ...patch } : row
            );
            setJobRows([...rowsForRun]);
          },
          false
        );

        const finalPath = pathValidation.outputPath;
        if (finalPath) {
          uploadFolderName = finalPath.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? uploadFolderName;
        }
        behavior = "merge";
      }

      if (cancelRequestedRef.current) {
        rowsForRun = rowsForRun.map((row) =>
          row.serverStatus === "queued" || (!row.serverStatus && row.status === "queued")
            ? { ...row, serverStatus: "skipped" }
            : row
        );
      }
      setJobRows(rowsForRun);
      const succeeded = rowsForRun.filter((row) => row.serverStatus === "done").length;
      const failed = rowsForRun.filter((row) => row.serverStatus === "failed").length;
      const skipped = rowsForRun.filter((row) =>
        row.status === "skipped" || row.serverStatus === "skipped"
      ).length;
      const inputBytes = rowsForRun.reduce((sum, row) => sum + (row.inputBytes ?? 0), 0);
      const outputBytes = rowsForRun.reduce((sum, row) => sum + (row.outputBytes ?? 0), 0);
      setSummary({
        succeeded,
        failed,
        skipped,
        inputBytes,
        outputBytes,
        savedPercent: inputBytes === 0
          ? 0
          : Math.round(((inputBytes - outputBytes) / inputBytes) * 100)
      });
    } catch (error) {
      setRequestError(error instanceof Error ? error.message : "The local file batch failed.");
    } finally {
      setRunning(false);
      setSubmitting(false);
    }
  }

  async function handleGenerate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canGenerate) return;
    if (mode === "local") {
      activeModeRef.current = "local";
      lastJobModeRef.current = "local";
      localReportGroupRef.current = crypto.randomUUID();
      await runLocalFiles(localRows);
      return;
    }
    activeModeRef.current = "urls";
    lastJobModeRef.current = "urls";
    setRequestError("");
    setSubmitting(true);
    const validRows = rows.filter((row) => row.status === "queued");
    const initialJobRows = validRows.map((row, index) => ({
      ...row,
      id: String(index + 1),
      serverStatus: "queued" as ItemStatus,
      inputBytes: undefined,
      outputBytes: undefined,
      error: undefined
    }));
    setJobRows(initialJobRows);

    try {
      const response = await fetch("/api/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectFolder,
          outputFolderName,
          settings: toSettingsPayload(settings),
          urls: validRows.map((row) => row.value)
        })
      });
      if (!response.ok) throw new Error(await responseError(response));
      const result = await response.json() as { jobId: string };
      attachJobEvents(result.jobId);
    } catch (error) {
      setRequestError(error instanceof Error ? error.message : "Could not create the job.");
    } finally {
      setSubmitting(false);
    }
  }

  async function cancelJob() {
    if (lastJobModeRef.current === "local") {
      cancelRequestedRef.current = true;
    }
    const currentJobId = activeJobIdRef.current ?? jobId;
    if (!currentJobId) return;
    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(currentJobId)}/cancel`, {
        method: "POST"
      });
      if (!response.ok) throw new Error(await responseError(response));
      setRequestError("");
    } catch (error) {
      setRequestError(error instanceof Error ? error.message : "Could not cancel the job.");
    }
  }

  async function retryFailed() {
    if (!jobId || !summary?.failed) return;
    if (lastJobModeRef.current === "local") {
      const failedRows = jobRows.filter((row) => row.serverStatus === "failed" && row.file);
      if (failedRows.length > 0) {
        localReportGroupRef.current = crypto.randomUUID();
        const selected: UrlRow[] = failedRows.map((row) => ({
          ...row,
          status: "queued" as const,
          serverStatus: "queued" as const,
          error: undefined
        }));
        const allRows = jobRows.map((row) => row.serverStatus === "failed"
          ? { ...row, serverStatus: "queued" as const, error: undefined }
          : row);
        await runLocalFiles(selected, allRows);
        return;
      }
    }
    setRequestError("");
    setSummary(null);
    setRunning(true);
    setJobRows((previous) => previous.map((row) =>
      row.serverStatus === "failed"
        ? { ...row, serverStatus: "queued", error: undefined }
        : row
    ));
    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/retry`, {
        method: "POST"
      });
      if (!response.ok) throw new Error(await responseError(response));
      connectToJob(jobId);
    } catch (error) {
      setRunning(false);
      setRequestError(error instanceof Error ? error.message : "Could not retry failed items.");
    }
  }

  async function openOutputFolder() {
    if (!jobId) return;
    try {
      const response = await fetch("/api/open-folder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId })
      });
      if (!response.ok) throw new Error(await responseError(response));
    } catch (error) {
      setRequestError(error instanceof Error ? error.message : "Could not open output folder.");
    }
  }

  const displayedRows = running || summary
    ? jobRows
    : inputRows;
  const completeCount = jobRows.filter((row) =>
    row.status === "skipped"
    || row.serverStatus === "done"
    || row.serverStatus === "failed"
    || row.serverStatus === "skipped"
  ).length;
  const progressPercent = jobRows.length
    ? Math.round((completeCount / jobRows.length) * 100)
    : 0;

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="wordmark" href="/" aria-label="Image Optimizer home">
          <span className="brand-mark" aria-hidden="true">IO</span>
          <span>Image Optimizer</span>
        </a>
        <span className={`connection ${connected ? "is-online" : connected === false ? "is-offline" : ""}`}>
          <span className="connection-dot" />
          {connected === null ? "Connecting" : connected ? "Local server ready" : "Server offline"}
        </span>
      </header>

      <div className="content">
        <section className="intro">
          <p className="eyebrow">LOCAL IMAGE WORKFLOW</p>
          <h1>Make a whole batch lighter.</h1>
          <p className="intro-copy">
            Bring your image links. Get optimized files back in a folder you choose.
            Everything stays on this machine.
          </p>
        </section>

        <form onSubmit={handleGenerate} noValidate>
          <section className="panel source-panel" aria-labelledby="source-heading">
            <div className="section-heading">
              <div>
                <p className="step-label">01 / SOURCE</p>
                <h2 id="source-heading">Where are your images?</h2>
              </div>
              <div className="segmented" role="group" aria-label="Input mode">
                <button
                  type="button"
                  className={mode === "urls" ? "selected" : ""}
                  aria-pressed={mode === "urls"}
                  disabled={running || submitting}
                  onClick={() => setMode("urls")}
                >
                  Image URLs
                </button>
                <button
                  type="button"
                  className={mode === "local" ? "selected" : ""}
                  aria-pressed={mode === "local"}
                  disabled={running || submitting}
                  onClick={() => setMode("local")}
                >
                  Local files
                </button>
              </div>
            </div>

            {mode === "local" ? (
              <>
                <input
                  ref={fileInputRef}
                  className="visually-hidden"
                  type="file"
                  accept="image/*"
                  multiple
                  disabled={running || submitting}
                  onChange={(event) => {
                    if (event.currentTarget.files) void addLocalFiles(event.currentTarget.files);
                    event.currentTarget.value = "";
                  }}
                  aria-label="Choose image files"
                />
                <div
                  className={`drop-zone ${isDragging ? "is-dragging" : ""} ${running ? "is-disabled" : ""}`}
                  role="button"
                  tabIndex={running || submitting ? -1 : 0}
                  aria-label="Choose image files or drop them here"
                  onClick={() => {
                    if (!running && !submitting) fileInputRef.current?.click();
                  }}
                  onKeyDown={(event) => {
                    if ((event.key === "Enter" || event.key === " ") && !running && !submitting) {
                      event.preventDefault();
                      fileInputRef.current?.click();
                    }
                  }}
                  onDragEnter={(event) => {
                    event.preventDefault();
                    if (!running) setIsDragging(true);
                  }}
                  onDragOver={(event) => event.preventDefault()}
                  onDragLeave={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                      setIsDragging(false);
                    }
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    setIsDragging(false);
                    if (!running && !submitting) void addLocalFiles(event.dataTransfer.files);
                  }}
                >
                  <span className="drop-icon" aria-hidden="true">↑</span>
                  <strong>Drop images here</strong>
                  <span>or <span className="drop-link">browse files</span></span>
                  <small>JPEG, PNG, GIF, WebP, TIFF, AVIF · Up to 50 MB each</small>
                </div>
                <div className="field-meta">
                  <span>Files are checked locally before upload. Up to 200 files.</span>
                  <span>{localRows.length} {localRows.length === 1 ? "file" : "files"}</span>
                </div>
              </>
            ) : (
              <>
                <label className="field-label" htmlFor="urls">Image links</label>
                <textarea
                  id="urls"
                  value={urlText}
                  onChange={(event) => setUrlText(event.target.value)}
                  placeholder={"Paste image links, one per line\n\nYou can also paste a JSON array of URLs."}
                  rows={5}
                  spellCheck={false}
                  aria-describedby="url-hint url-validation"
                  disabled={running || submitting}
                />
                <div className="field-meta">
                  <span id="url-hint">Direct image links work best. Up to 200 per batch.</span>
                  <span>{rows.length} {rows.length === 1 ? "link" : "links"}</span>
                </div>
                {inputProblem && urlText.trim() && (
                  <p className="field-error" id="url-validation">{inputProblem}</p>
                )}
              </>
            )}
          </section>

          <section className="panel destination-panel" aria-labelledby="destination-heading">
            <div className="section-heading">
              <div>
                <p className="step-label">02 / DESTINATION</p>
                <h2 id="destination-heading">Where should they go?</h2>
              </div>
            </div>
            <div className="destination-grid">
              <div className="field">
                <label className="field-label" htmlFor="project-folder">Project folder</label>
                <input
                  id="project-folder"
                  type="text"
                  value={projectFolder}
                  onChange={(event) => {
                    setProjectFolder(event.target.value);
                    setPathTouched(true);
                  }}
                  placeholder="/Users/you/Projects"
                  list="recent-project-folders"
                  autoComplete="off"
                  aria-describedby="project-folder-help"
                  disabled={running || submitting}
                />
                <datalist id="recent-project-folders">
                  {recentPaths.map((folder) => <option key={folder} value={folder} />)}
                </datalist>
                <span className="field-hint" id="project-folder-help">
                  Absolute path on this computer
                </span>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="output-folder">Output folder name</label>
                <input
                  id="output-folder"
                  type="text"
                  value={outputFolderName}
                  onChange={(event) => setOutputFolderName(event.target.value)}
                  placeholder="optimized-images"
                  aria-describedby="output-folder-help"
                  disabled={running || submitting}
                />
                <span className="field-hint" id="output-folder-help">
                  Invalid characters will be cleaned up
                </span>
              </div>
            </div>
            {pathValidation.status === "valid" && pathValidation.outputPath ? (
              <div className="resolved-path">
                <span className="resolved-check" aria-hidden="true">✓</span>
                <div>
                  <span className="resolved-label">Files will be saved to</span>
                  <code>{pathValidation.outputPath}</code>
                </div>
              </div>
            ) : (
              <div className={`path-feedback ${pathValidation.status === "invalid" ? "has-error" : ""}`} role="status">
                {pathValidation.status === "checking"
                  ? "Checking folder access…"
                  : pathValidation.status === "invalid"
                    ? pathValidation.error
                    : pathTouched && !projectFolder.trim()
                      ? "Enter a project folder to check the destination."
                      : "The final path appears here after the folder is validated."}
              </div>
            )}
            <div className="existing-row">
              <label className="field-label" htmlFor="existing-behavior">If the folder already exists</label>
              <select
                id="existing-behavior"
                value={settings.existingFolderBehavior}
                disabled={running || submitting}
                onChange={(event) => updateSettings({
                  existingFolderBehavior: event.target.value as ExistingFolderBehavior
                })}
              >
                <option value="merge">Add to it — keep existing files</option>
                <option value="new">Create a new numbered folder</option>
                <option value="overwrite">Overwrite matching files</option>
              </select>
            </div>
          </section>

          <section className="panel settings-panel" aria-labelledby="settings-heading">
            <div className="section-heading">
              <div>
                <p className="step-label">03 / OUTPUT</p>
                <h2 id="settings-heading">Choose your finish</h2>
              </div>
              <span className="section-aside">Shared settings for every image</span>
            </div>
            <div className="settings-grid">
              <div className="field">
                <label className="field-label" htmlFor="format">Format</label>
                <select
                  id="format"
                  value={settings.format}
                  disabled={running || submitting}
                  onChange={(event) => changeFormat(event.target.value as OutputFormat)}
                >
                  <option value="webp">WebP</option>
                  <option value="avif">AVIF</option>
                  <option value="jpeg">JPEG</option>
                  <option value="png">PNG</option>
                  <option value="original">Keep original</option>
                </select>
              </div>
              <div className="field dimension-field">
                <label className="field-label" htmlFor="width">Maximum size</label>
                <div className="dimensions">
                  <input
                    id="width"
                    inputMode="numeric"
                    value={settings.width}
                    onChange={(event) => updateSettings({ width: event.target.value })}
                    placeholder="Width"
                    aria-label="Maximum width in pixels"
                    disabled={running || submitting}
                  />
                  <span aria-hidden="true">×</span>
                  <input
                    id="height"
                    inputMode="numeric"
                    value={settings.height}
                    onChange={(event) => updateSettings({ height: event.target.value })}
                    placeholder="Height"
                    aria-label="Maximum height in pixels"
                    disabled={running || submitting}
                  />
                </div>
                <span className="field-hint">Pixels · leave either blank to keep ratio</span>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="fit">Fit</label>
                <select
                  id="fit"
                  value={settings.fit}
                  disabled={running || submitting}
                  onChange={(event) => updateSettings({ fit: event.target.value as FitMode })}
                >
                  <option value="inside">Inside — fit within</option>
                  <option value="cover">Cover — crop to fill</option>
                  <option value="contain">Contain — pad to fit</option>
                </select>
              </div>
              <div className="field quality-field">
                <label className="field-label" htmlFor="quality">
                  Quality <output htmlFor="quality">{settings.quality}</output>
                </label>
                <input
                  id="quality"
                  type="range"
                  min="1"
                  max="100"
                  value={settings.quality}
                  disabled={running || submitting}
                  onChange={(event) => updateSettings({ quality: Number(event.target.value) })}
                />
                <span className="field-hint">Higher means larger files</span>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="background">Background</label>
                <div className="color-control">
                  <input
                    id="background"
                    type="color"
                    value={settings.background}
                    disabled={running || submitting}
                    onChange={(event) => updateSettings({ background: event.target.value })}
                  />
                  <span>{settings.background.toUpperCase()}</span>
                </div>
                <span className="field-hint">For transparency and padding</span>
              </div>
              <fieldset className="field filename-field">
                <legend className="field-label">Filename pattern</legend>
                <div className="radio-options">
                  <label>
                    <input
                      type="radio"
                      name="filename-pattern"
                      value="original"
                      checked={settings.filenamePattern === "original"}
                      disabled={running || submitting}
                      onChange={() => updateSettings({ filenamePattern: "original" })}
                    />
                    <span>Original names</span>
                  </label>
                  <label>
                    <input
                      type="radio"
                      name="filename-pattern"
                      value="numbered"
                      checked={settings.filenamePattern === "numbered"}
                      disabled={running || submitting}
                      onChange={() => updateSettings({
                        filenamePattern: "numbered",
                        filenamePrefix: settings.filenamePrefix || outputFolderName
                      })}
                    />
                    <span>Numbered</span>
                  </label>
                </div>
                {settings.filenamePattern === "numbered" && (
                  <input
                    className="prefix-input"
                    type="text"
                    value={settings.filenamePrefix}
                    onChange={(event) => updateSettings({ filenamePrefix: event.target.value })}
                    placeholder={outputFolderName || "image"}
                    aria-label="Filename prefix"
                    disabled={running || submitting}
                  />
                )}
              </fieldset>
            </div>
            <label className="check-option upscale-option">
              <input
                type="checkbox"
                checked={settings.allowUpscale}
                disabled={running || submitting}
                onChange={(event) => updateSettings({ allowUpscale: event.target.checked })}
              />
              <span className="check-copy">
                <strong>Allow upscaling</strong>
                <small>Enlarge images smaller than the target dimensions</small>
              </span>
            </label>
            {dimensionProblem && <p className="field-error">{dimensionProblem}</p>}
            {prefixProblem && <p className="field-error">{prefixProblem}</p>}
          </section>

          <section className="run-controls" aria-label="Batch controls">
            <div>
              <p className="run-note">
                {running
                  ? "You can leave this tab open while your images are processed."
                  : "Images are fetched and processed locally on your machine."}
              </p>
              {disabledReason && !running && (
                <p className="disabled-reason" role="status">{disabledReason}</p>
              )}
            </div>
            {running ? (
              <button className="primary-button cancel-button" type="button" onClick={cancelJob}>
                <span aria-hidden="true">×</span> Cancel batch
              </button>
            ) : (
              <button className="primary-button" type="submit" disabled={!canGenerate}>
                <span aria-hidden="true">{submitting ? "…" : "↗"}</span>
                {submitting ? "Starting batch…" : "Generate images"}
              </button>
            )}
          </section>
        </form>

        {(inputRows.length > 0 || running || summary) && (
          <section className="panel queue-panel" aria-labelledby="queue-heading">
            <div className="section-heading queue-heading">
              <div>
                <p className="step-label">{running || summary ? "04 / BATCH" : "LINK CHECK"}</p>
                <h2 id="queue-heading">
                  {running ? "Working through your batch" : summary ? "Batch results" : "Your image links"}
                </h2>
              </div>
              {running && <span className="live-label"><span /> LIVE</span>}
            </div>

            {running && (
              <div className="progress-block">
                <div className="progress-meta">
                  <span>{completeCount} of {jobRows.length} complete</span>
                  <strong>{progressPercent}%</strong>
                </div>
                <progress value={progressPercent} max={100} aria-label="Overall batch progress" />
              </div>
            )}

            {summary && (
              <div className={`summary-banner ${summary.failed ? "has-failures" : "all-good"}`} role="status">
                <div className="summary-main">
                  <span className="summary-icon" aria-hidden="true">
                    {summary.failed ? "!" : "✓"}
                  </span>
                  <div>
                    <strong>
                      {summary.succeeded} done{summary.failed ? `, ${summary.failed} failed` : ""}
                    </strong>
                    <span>
                      {summary.skipped ? `${summary.skipped} skipped · ` : ""}
                      {formatBytes(summary.inputBytes)} → {formatBytes(summary.outputBytes)}
                      {" · "}{summary.savedPercent >= 0 ? `${summary.savedPercent}% smaller` : `${Math.abs(summary.savedPercent)}% larger`}
                    </span>
                  </div>
                </div>
                <div className="summary-actions">
                  {summary.failed > 0 && (
                    <button className="secondary-button" type="button" onClick={retryFailed}>
                      Retry failed
                    </button>
                  )}
                  <button className="text-button" type="button" onClick={openOutputFolder}>
                    Open output folder ↗
                  </button>
                </div>
              </div>
            )}

            {requestError && (
              <div className="notice-error" role="alert">
                <span>{requestError}</span>
                <button type="button" aria-label="Dismiss error" onClick={() => setRequestError("")}>×</button>
              </div>
            )}

            <ul className="url-list" aria-live="polite" aria-relevant="additions text">
              {displayedRows.map((row) => {
                const status = row.serverStatus ?? row.status;
                return (
                  <li className={`url-row status-${status}`} key={row.id}>
                    <span className={`status-mark ${status === "downloading" || status === "processing" ? "is-active" : ""}`} aria-hidden="true">
                      {status === "done" ? "✓" : status === "failed" || status === "invalid" ? "!" : status === "duplicate" ? "↻" : status === "downloading" || status === "processing" ? "" : "·"}
                    </span>
                    <div className="url-detail">
                      <span className="url-value" title={row.value}>{row.value}</span>
                      {(row.error || row.detail) && <span className="url-error">{row.error || row.detail}</span>}
                      {(row.inputBytes !== undefined || row.outputBytes !== undefined || row.size !== undefined) && (
                        <span className="url-size">
                          {row.inputBytes === undefined
                            ? row.size === undefined ? "" : formatBytes(row.size)
                            : formatBytes(row.inputBytes)}
                          {row.outputBytes === undefined ? "" : ` → ${formatBytes(row.outputBytes)}`}
                        </span>
                      )}
                    </div>
                    <span className={`status-badge badge-${status}`}>
                      {status === "queued" ? "Ready" : status}
                    </span>
                    {!running && !submitting && !summary && (
                      <button
                        type="button"
                        className="remove-button"
                        aria-label={`Remove ${row.value}`}
                        onClick={() => removeRow(row.id)}
                      >
                        ×
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>

            {inputRows.length > 0 && !running && !summary && (
              <p className="list-footnote">
                {inputRows.filter((row) => row.status === "queued").length} ready to process.
                {mode === "urls"
                  && rows.some((row) => row.status === "invalid" || row.status === "duplicate")
                  ? " Remove duplicates or fix invalid links to continue."
                  : ""}
              </p>
            )}
          </section>
        )}

        <footer className="page-footer">
          <span>Private by design. Your images never leave this computer.</span>
          <span>Image Optimizer · Local workspace</span>
        </footer>
      </div>
    </main>
  );
}
