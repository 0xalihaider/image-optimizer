import { readFile } from "node:fs/promises";
import path from "node:path";
import { processImage } from "../server/src/pipeline/process.js";
import { writeImage } from "../server/src/pipeline/write.js";
import type { JobSettings } from "@image-optimizer/shared";

const [inputArgument, outputDirectoryArgument] = process.argv.slice(2);

if (!inputArgument) {
  console.error("Usage: npx tsx scripts/try-process.ts <image-path> [output-directory]");
  process.exitCode = 1;
} else {
  void (async () => {
    const inputPath = path.resolve(inputArgument);
    const outputDirectory = path.resolve(
      outputDirectoryArgument ?? path.dirname(inputPath)
    );

    try {
      const input = await readFile(inputPath);
      const settings: JobSettings = {
        format: "webp",
        fit: "inside",
        quality: 80,
        allowUpscale: false,
        background: "#ffffff",
        filenamePattern: "original",
        existingFolderBehavior: "merge"
      };
      const processed = await processImage(input, settings);
      const written = await writeImage(
        outputDirectory,
        path.basename(inputPath),
        processed.data,
        "webp",
        settings.filenamePattern
      );

      console.log(`Wrote ${written.outputPath}`);
      console.log(processed.info);
      for (const warning of processed.warnings) {
        console.warn(`Warning: ${warning}`);
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    }
  })();
}
