import path from "node:path";
import { JobStore } from "../server/src/pipeline/runJob.js";
import type { JobSettings } from "@image-optimizer/shared";

const urls = process.argv.slice(2);
if (urls.length !== 3 || urls.some((url) => !url.trim())) {
  console.error("Usage: npx tsx scripts/try-job.ts <url-1> <url-2> <url-3>");
  process.exitCode = 1;
} else {
  const settings: JobSettings = {
    format: "webp",
    fit: "inside",
    quality: 80,
    allowUpscale: false,
    background: "#ffffff",
    filenamePattern: { type: "numbered", prefix: "image" },
    existingFolderBehavior: "merge"
  };
  const store = new JobStore();
  const job = store.createJob({
    settings,
    projectFolder: process.cwd(),
    outputFolderName: "job-output",
    items: urls.map((url, index) => ({
      id: String(index + 1),
      source: { type: "url", url }
    }))
  });

  job.events.on("event", (event) => {
    console.log(JSON.stringify(event));
  });
  const completion = store.startJob(job.id);
  process.once("SIGINT", () => {
    if (job.status === "running") {
      store.cancelJob(job.id);
    }
  });
  void completion.catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
