import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { sanitizeFolderName } from "./sanitizeFolderName.js";

export type ExistingFolderBehavior = "overwrite" | "merge" | "new";

async function pathExists(candidate: string): Promise<boolean> {
  try {
    await lstat(candidate);
    return true;
  } catch (error) {
    if (
      typeof error === "object"
      && error !== null
      && "code" in error
      && error.code === "ENOENT"
    ) {
      return false;
    }
    throw error;
  }
}

function assertInsideProject(projectPath: string, candidatePath: string): void {
  const relativePath = path.relative(projectPath, candidatePath);
  if (
    relativePath === ".."
    || relativePath.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativePath)
  ) {
    throw new Error("Output folder must stay inside the project folder.");
  }
}

async function resolveExistingPath(candidatePath: string): Promise<string> {
  let metadata;
  try {
    metadata = await lstat(candidatePath);
  } catch (error) {
    if (
      typeof error === "object"
      && error !== null
      && "code" in error
      && error.code === "ENOENT"
    ) {
      return candidatePath;
    }
    throw error;
  }

  return metadata.isSymbolicLink()
    ? realpath(candidatePath)
    : candidatePath;
}

export async function resolveOutputDir(
  projectFolder: string,
  folderName: string,
  behavior: ExistingFolderBehavior
): Promise<string> {
  if (!["overwrite", "merge", "new"].includes(behavior)) {
    throw new Error(`Unsupported existing-folder behavior: ${behavior}`);
  }

  const projectPath = await realpath(path.resolve(projectFolder));
  const projectStats = await stat(projectPath);
  if (!projectStats.isDirectory()) {
    throw new Error("Project folder must be an existing directory.");
  }

  const safeFolderName = sanitizeFolderName(folderName);
  let candidatePath = path.resolve(projectPath, safeFolderName);
  assertInsideProject(projectPath, candidatePath);

  const existing = await pathExists(candidatePath);
  if (behavior === "new" && existing) {
    let suffix = 2;
    do {
      candidatePath = path.resolve(projectPath, `${safeFolderName}-${suffix}`);
      assertInsideProject(projectPath, candidatePath);
      suffix += 1;
    } while (await pathExists(candidatePath));
  }

  const resolvedCandidate = await resolveExistingPath(candidatePath);
  assertInsideProject(projectPath, resolvedCandidate);

  if (await pathExists(candidatePath)) {
    const outputStats = await stat(candidatePath);
    if (!outputStats.isDirectory()) {
      throw new Error("Output path exists and is not a directory.");
    }
  }

  return candidatePath;
}
