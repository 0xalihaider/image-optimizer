export type BatchPhase = "idle" | "ready" | "running" | "finished" | "cancelled";
export type InputMode = "urls" | "local";
export type ItemStatus =
  | "queued"
  | "downloading"
  | "processing"
  | "done"
  | "failed"
  | "skipped"
  | "invalid"
  | "duplicate";

export interface BatchRow {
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
  downloadName?: string;
  error?: string;
}

export interface BatchSummary {
  succeeded: number;
  failed: number;
  skipped: number;
  inputBytes: number;
  outputBytes: number;
  savedPercent: number;
}

export interface BatchState {
  phase: BatchPhase;
  mode: InputMode;
  urlText: string;
  localRows: BatchRow[];
  jobRows: BatchRow[];
  jobId: string | null;
  summary: BatchSummary | null;
  progress: { complete: number; total: number };
  submitting: boolean;
  requestError: string;
}

export type BatchAction =
  | { type: "set-mode"; mode: InputMode }
  | { type: "set-url-text"; value: string }
  | { type: "add-local-rows"; rows: BatchRow[] }
  | { type: "remove-local-row"; id: string }
  | { type: "start-new-batch" }
  | { type: "start-run"; mode: InputMode; rows: BatchRow[] }
  | { type: "retry-run" }
  | { type: "set-job-id"; id: string }
  | {
      type: "set-job-rows";
      rows: BatchRow[] | ((current: BatchRow[]) => BatchRow[]);
    }
  | { type: "set-summary"; summary: BatchSummary }
  | { type: "mark-cancelled" }
  | { type: "set-running"; value: boolean }
  | { type: "set-submitting"; value: boolean }
  | { type: "set-request-error"; value: string };

export function createInitialBatchState(mode: InputMode = "urls"): BatchState {
  return {
    phase: "idle",
    mode,
    urlText: "",
    localRows: [],
    jobRows: [],
    jobId: null,
    summary: null,
    progress: { complete: 0, total: 0 },
    submitting: false,
    requestError: ""
  };
}

export function getModeInputRows(
  mode: InputMode,
  urlRows: BatchRow[],
  localRows: BatchRow[]
): BatchRow[] {
  return mode === "local" ? localRows : urlRows;
}

export function startNewBatch(state: BatchState): BatchState {
  if (state.phase === "running" || state.submitting) {
    return state;
  }
  return {
    ...createInitialBatchState(state.mode)
  };
}

function isComplete(row: BatchRow): boolean {
  const status = row.serverStatus ?? row.status;
  return status === "done" || status === "failed" || status === "skipped";
}

function withProgress(rows: BatchRow[]): { complete: number; total: number } {
  return {
    complete: rows.filter(isComplete).length,
    total: rows.length
  };
}

export function batchReducer(state: BatchState, action: BatchAction): BatchState {
  if ((state.phase === "running" || state.submitting) && (
    action.type === "set-url-text"
    || action.type === "add-local-rows"
    || action.type === "remove-local-row"
    || action.type === "set-mode"
  )) {
    return state;
  }

  switch (action.type) {
    case "set-mode": {
      const base = state.phase === "finished" || state.phase === "cancelled"
        ? startNewBatch(state)
        : state;
      const hasInput = action.mode === "urls"
        ? Boolean(base.urlText.trim())
        : base.localRows.length > 0;
      return {
        ...base,
        mode: action.mode,
        phase: hasInput ? "ready" : "idle"
      };
    }
    case "set-url-text": {
      const base = state.phase === "finished" || state.phase === "cancelled"
        ? startNewBatch(state)
        : state;
      return {
        ...base,
        urlText: action.value,
        phase: action.value.trim() ? "ready" : "idle"
      };
    }
    case "add-local-rows": {
      if (state.phase === "finished" || state.phase === "cancelled") {
        const base = startNewBatch(state);
        return {
          ...base,
          localRows: action.rows,
          phase: action.rows.length ? "ready" : "idle"
        };
      }
      const localRows = [...state.localRows, ...action.rows];
      return {
        ...state,
        localRows,
        phase: localRows.length ? "ready" : state.phase
      };
    }
    case "remove-local-row": {
      const localRows = state.localRows.filter((row) => row.id !== action.id);
      return {
        ...state,
        localRows,
        phase: state.mode === "urls"
          ? state.urlText.trim() ? "ready" : "idle"
          : localRows.length ? "ready" : "idle"
      };
    }
    case "start-new-batch":
      return startNewBatch(state);
    case "start-run":
      return {
        ...state,
        phase: "running",
        mode: action.mode,
        jobRows: action.rows,
        jobId: null,
        summary: null,
        progress: withProgress(action.rows),
        submitting: true,
        requestError: ""
      };
    case "retry-run": {
      const jobRows = state.jobRows.map((row) => row.serverStatus === "failed"
        ? { ...row, serverStatus: "queued" as const, error: undefined }
        : row);
      return {
        ...state,
        phase: "running",
        jobRows,
        summary: null,
        progress: withProgress(jobRows),
        submitting: true,
        requestError: ""
      };
    }
    case "set-job-id":
      return { ...state, jobId: action.id, phase: "running" };
    case "set-job-rows": {
      const jobRows = typeof action.rows === "function"
        ? action.rows(state.jobRows)
        : action.rows;
      return {
        ...state,
        jobRows,
        progress: withProgress(jobRows)
      };
    }
    case "set-summary":
      return {
        ...state,
        phase: state.phase === "cancelled" ? "cancelled" : "finished",
        urlText: "",
        localRows: [],
        summary: action.summary,
        submitting: false
      };
    case "mark-cancelled":
      return { ...state, phase: "cancelled", submitting: false };
    case "set-running":
      return {
        ...state,
        phase: action.value
          ? "running"
          : state.phase === "cancelled"
            ? "cancelled"
            : state.summary
              ? "finished"
              : (state.mode === "urls" ? state.urlText.trim() : state.localRows.length)
                ? "ready"
                : "idle"
      };
    case "set-submitting":
      return { ...state, submitting: action.value };
    case "set-request-error":
      return { ...state, requestError: action.value };
  }
}

const PERSISTED_KEYS = new Set([
  "image-optimizer.settings",
  "image-optimizer.recent-projects",
  "image-optimizer.last-destination-mode"
]);

export function clearLegacyItemStorage(storage: Storage): void {
  for (let index = storage.length - 1; index >= 0; index -= 1) {
    const key = storage.key(index);
    if (key?.startsWith("image-optimizer.") && !PERSISTED_KEYS.has(key)) {
      storage.removeItem(key);
    }
  }
}

export function persistPreferences(
  storage: Storage,
  settings: object,
  recentProjectFolders: string[],
  destinationMode: string
): void {
  storage.setItem("image-optimizer.settings", JSON.stringify(settings));
  storage.setItem(
    "image-optimizer.recent-projects",
    JSON.stringify(recentProjectFolders.slice(0, 8))
  );
  storage.setItem(
    "image-optimizer.last-destination-mode",
    JSON.stringify(destinationMode)
  );
}
