import { describe, expect, it } from "vitest";
import {
  batchReducer,
  clearLegacyItemStorage,
  createInitialBatchState,
  getModeInputRows,
  persistPreferences
} from "./batchState";

describe("batchReducer lifecycle", () => {
  it("starts a clean batch when new URL input arrives after finishing", () => {
    const finished = {
      ...createInitialBatchState(),
      phase: "finished" as const,
      urlText: "https://example.test/old.png",
      jobRows: [{
        id: "1",
        value: "https://example.test/old.png",
        status: "queued" as const,
        serverStatus: "done" as const
      }],
      jobId: "job-old",
      summary: {
        succeeded: 1,
        failed: 0,
        skipped: 0,
        inputBytes: 100,
        outputBytes: 40,
        savedPercent: 60
      },
      progress: { complete: 1, total: 1 }
    };

    const next = batchReducer(finished, {
      type: "set-url-text",
      value: "https://example.test/new.png"
    });

    expect(next).toMatchObject({
      phase: "ready",
      urlText: "https://example.test/new.png",
      jobRows: [],
      jobId: null,
      summary: null,
      progress: { complete: 0, total: 0 }
    });

  });

  it("starts a clean local batch when files are added after cancellation", () => {
    const cancelled = {
      ...createInitialBatchState("local"),
      phase: "cancelled" as const,
      localRows: [{ id: "old", value: "old.png", status: "queued" as const }],
      jobRows: [{ id: "old", value: "old.png", status: "queued" as const }],
      jobId: "job-old",
      summary: {
        succeeded: 0,
        failed: 0,
        skipped: 1,
        inputBytes: 0,
        outputBytes: 0,
        savedPercent: 0
      }
    };

    const next = batchReducer(cancelled, {
      type: "add-local-rows",
      rows: [{ id: "new", value: "new.png", status: "queued" }]
    });

    expect(next.phase).toBe("ready");
    expect(next.localRows.map((row) => row.id)).toEqual(["new"]);
    expect(next.jobRows).toEqual([]);
    expect(next.jobId).toBeNull();
    expect(next.summary).toBeNull();
  });

  it("moves completed inputs into results and leaves the next URL field empty", () => {
    const running = {
      ...createInitialBatchState("local"),
      phase: "running" as const,
      urlText: "old URL",
      localRows: [{ id: "file", value: "old.png", status: "queued" as const }],
      jobRows: [{ id: "file", value: "old.png", status: "queued" as const }]
    };

    const finished = batchReducer(running, {
      type: "set-summary",
      summary: {
        succeeded: 1,
        failed: 0,
        skipped: 0,
        inputBytes: 120,
        outputBytes: 80,
        savedPercent: 33
      }
    });

    expect(finished.phase).toBe("finished");
    expect(finished.urlText).toBe("");
    expect(finished.localRows).toEqual([]);
    expect(finished.jobRows).toHaveLength(1);
  });

  it("does not accept input while the batch is running", () => {
    const running = {
      ...createInitialBatchState("local"),
      phase: "running" as const,
      localRows: [{
        id: "existing",
        value: "existing.png",
        status: "queued" as const
      }]
    };

    expect(batchReducer(running, {
      type: "add-local-rows",
      rows: [{ id: "new", value: "new.png", status: "queued" }]
    })).toBe(running);
    expect(batchReducer(running, {
      type: "set-url-text",
      value: "https://example.test/new.png"
    })).toBe(running);
  });

  it("keeps URL and local input lists isolated by mode", () => {
    const urlRows = [{ id: "url", value: "https://example.test/a.png", status: "queued" as const }];
    const localRows = [{ id: "file", value: "photo.png", status: "queued" as const }];

    expect(getModeInputRows("urls", urlRows, localRows)).toEqual(urlRows);
    expect(getModeInputRows("local", urlRows, localRows)).toEqual(localRows);
  });

  it("clears all batch inputs and results when New batch is selected", () => {
    const state = {
      ...createInitialBatchState("local"),
      phase: "cancelled" as const,
      urlText: "https://example.test/old.png",
      localRows: [{ id: "local", value: "old.png", status: "queued" as const }],
      jobRows: [{ id: "1", value: "old.png", status: "queued" as const }],
      jobId: "job-old",
      summary: {
        succeeded: 0,
        failed: 0,
        skipped: 1,
        inputBytes: 0,
        outputBytes: 0,
        savedPercent: 0
      }
    };

    expect(batchReducer(state, { type: "start-new-batch" })).toEqual(
      createInitialBatchState("local")
    );
  });
});

describe("clearLegacyItemStorage", () => {
  it("removes old item state and persists only user preferences", () => {
    const values = new Map([
      ["image-optimizer.settings", "{}"],
      ["image-optimizer.recent-projects", "[]"],
      ["image-optimizer.last-destination-mode", "\"subfolder\""],
      ["image-optimizer.url-text", "https://example.test/old.png"],
      ["image-optimizer.local-files", "[legacy]"],
      ["unrelated.application.key", "leave-me"]
    ]);
    const storage: Storage = {
      get length() { return values.size; },
      clear: () => values.clear(),
      getItem: (key) => values.get(key) ?? null,
      key: (index) => [...values.keys()][index] ?? null,
      removeItem: (key) => { values.delete(key); },
      setItem: (key, value) => { values.set(key, value); }
    };

    clearLegacyItemStorage(storage);
    persistPreferences(storage, { format: "webp" }, ["/project"], "download");

    expect([...values.keys()].sort()).toEqual([
      "image-optimizer.last-destination-mode",
      "image-optimizer.recent-projects",
      "image-optimizer.settings",
      "unrelated.application.key"
    ]);
    expect(values.get("image-optimizer.settings")).toBe('{"format":"webp"}');
  });
});
