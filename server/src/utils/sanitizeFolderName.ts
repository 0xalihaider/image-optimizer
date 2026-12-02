const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function sanitizeFolderName(name: string): string {
  const sanitized = name
    .normalize("NFC")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[. -]+$/g, "")
    .slice(0, 255)
    .replace(/[. -]+$/g, "");

  if (!sanitized) {
    throw new Error("Folder name must contain at least one valid character.");
  }

  if (WINDOWS_RESERVED_NAME.test(sanitized)) {
    return `${sanitized.slice(0, 245).replace(/[. -]+$/g, "")}-folder`;
  }

  return sanitized;
}
