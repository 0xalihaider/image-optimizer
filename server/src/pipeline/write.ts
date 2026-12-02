import { lstat, open, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { JobSettings } from "@image-optimizer/shared";
import { sanitizeFolderName } from "../utils/sanitizeFolderName.js";

export type EncodedImageFormat = "avif" | "webp" | "jpeg" | "png";

const EXTENSIONS: Record<EncodedImageFormat, string> = {
  avif: ".avif",
  webp: ".webp",
  jpeg: ".jpg",
  png: ".png"
};

function getBaseName(
  inputName: string,
  pattern: JobSettings["filenamePattern"],
  sequenceNumber: number
): string {
  if (pattern === "original") {
    const sourceBaseName = path.posix.basename(inputName.replace(/\\/g, "/"));
    const sourceStem = path.posix.parse(sourceBaseName).name;
    return sanitizeFolderName(sourceStem);
  }

  const prefix = sanitizeFolderName(pattern.prefix);
  const paddedSequence = String(sequenceNumber).padStart(3, "0");
  return `${prefix}-${paddedSequence}`;
}

export async function writeImage(
  outputDir: string,
  inputName: string,
  data: Buffer,
  format: EncodedImageFormat,
  filenamePattern: JobSettings["filenamePattern"],
  sequenceNumber = 1,
  conflictBehavior: boolean | "rename" | "overwrite" | "skip" = "rename"
): Promise<{ fileName: string; outputPath: string; skipped?: boolean }> {
  if (!Number.isSafeInteger(sequenceNumber) || sequenceNumber < 1) {
    throw new Error("Sequence number must be a positive safe integer.");
  }

  const behavior = typeof conflictBehavior === "boolean"
    ? conflictBehavior ? "overwrite" : "rename"
    : conflictBehavior;
  const baseName = getBaseName(inputName, filenamePattern, sequenceNumber);
  const extension = EXTENSIONS[format];
  if (behavior === "overwrite") {
    const fileName = `${baseName.slice(0, 255 - extension.length).replace(/[. -]+$/g, "")}${extension}`;
    if (fileName === extension) {
      throw new Error("Filename is too long to create a safe output name.");
    }
    const outputPath = path.join(outputDir, fileName);
    const temporaryPath = path.join(outputDir, `.image-${randomUUID()}.tmp`);
    let temporaryHandle;
    try {
      temporaryHandle = await open(temporaryPath, "wx");
      await temporaryHandle.writeFile(data);
      await temporaryHandle.close();
      temporaryHandle = undefined;

      try {
        const existing = await lstat(outputPath);
        if (!existing.isFile()) {
          throw new Error("Cannot overwrite a non-file output path.");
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
      await rename(temporaryPath, outputPath);
      return { fileName, outputPath };
    } catch (error) {
      await temporaryHandle?.close();
      await unlink(temporaryPath).catch((cleanupError: unknown) => {
        if (
          typeof cleanupError === "object"
          && cleanupError !== null
          && "code" in cleanupError
          && cleanupError.code !== "ENOENT"
        ) {
          throw cleanupError;
        }
      });
      throw error;
    }
  }

  if (behavior === "skip") {
    const fileName = `${baseName.slice(0, 255 - extension.length).replace(/[. -]+$/g, "")}${extension}`;
    if (fileName === extension) {
      throw new Error("Filename is too long to create a safe output name.");
    }
    const outputPath = path.join(outputDir, fileName);
    let fileHandle;
    try {
      fileHandle = await open(outputPath, "wx");
    } catch (error) {
      if (
        typeof error === "object"
        && error !== null
        && "code" in error
        && error.code === "EEXIST"
      ) {
        return { fileName, outputPath, skipped: true };
      }
      throw error;
    }
    try {
      await fileHandle.writeFile(data);
      await fileHandle.close();
      return { fileName, outputPath };
    } catch (error) {
      await fileHandle.close();
      await unlink(outputPath);
      throw error;
    }
  }

  let collision = 1;

  while (true) {
    const suffix = collision === 1 ? "" : `-${collision}`;
    const maxBaseLength = 255 - suffix.length - extension.length;
    const safeBaseName = baseName
      .slice(0, maxBaseLength)
      .replace(/[. -]+$/g, "");
    if (!safeBaseName) {
      throw new Error("Filename is too long to create a safe output name.");
    }
    const fileName = `${safeBaseName}${suffix}${extension}`;
    const outputPath = path.join(outputDir, fileName);
    let fileHandle;

    try {
      fileHandle = await open(outputPath, "wx");
    } catch (error) {
      if (
        typeof error === "object"
        && error !== null
        && "code" in error
        && error.code === "EEXIST"
      ) {
        collision += 1;
        continue;
      }
      throw error;
    }

    try {
      await fileHandle.writeFile(data);
      await fileHandle.close();
      return { fileName, outputPath };
    } catch (error) {
      await fileHandle.close();
      await unlink(outputPath);
      throw error;
    }
  }
}
