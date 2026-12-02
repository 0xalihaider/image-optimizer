import { describe, expect, it } from "vitest";
import { inspectLocalFile, MAX_LOCAL_FILE_BYTES } from "./localFiles";

function fileWithBytes(name: string, bytes: number[], size = bytes.length): File {
  const content = new Uint8Array(size);
  content.set(bytes.slice(0, size));
  return new File([content], name);
}

describe("inspectLocalFile", () => {
  it("recognizes image bytes even when the file extension is misleading", async () => {
    const file = fileWithBytes("photo.jpg", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await expect(inspectLocalFile(file)).resolves.toEqual({ valid: true });
  });

  it("flags zero-byte files", async () => {
    const file = new File([], "empty.png");
    await expect(inspectLocalFile(file)).resolves.toEqual({
      valid: false,
      error: "Empty file."
    });
  });

  it("flags non-images before upload", async () => {
    const file = fileWithBytes("document.pdf", [0x25, 0x50, 0x44, 0x46, 0x2d]);
    await expect(inspectLocalFile(file)).resolves.toEqual({
      valid: false,
      error: "Not an image."
    });
  });

  it("rejects files exceeding the per-image limit without reading their content", async () => {
    const file = new File([new Uint8Array(1)], "large.png");
    Object.defineProperty(file, "size", { value: MAX_LOCAL_FILE_BYTES + 1 });
    await expect(inspectLocalFile(file)).resolves.toEqual({
      valid: false,
      error: "File exceeds the 50 MB limit."
    });
  });
});
