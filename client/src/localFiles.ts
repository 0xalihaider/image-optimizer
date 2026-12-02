export const MAX_LOCAL_FILE_BYTES = 50 * 1024 * 1024;

export interface LocalFileCheck {
  valid: boolean;
  error?: string;
}

function isImageSignature(bytes: Uint8Array): boolean {
  if (
    bytes.length >= 8
    && bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
    && bytes[4] === 0x0d
    && bytes[5] === 0x0a
    && bytes[6] === 0x1a
    && bytes[7] === 0x0a
  ) {
    return true;
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return true;
  }
  if (
    bytes.length >= 6
    && String.fromCharCode(...bytes.slice(0, 6)).match(/^GIF8[79]a$/)
  ) {
    return true;
  }
  if (
    bytes.length >= 12
    && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF"
    && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
  ) {
    return true;
  }
  if (
    bytes.length >= 4
    && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0)
      || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0 && bytes[3] === 0x2a))
  ) {
    return true;
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return true;
  }
  if (
    bytes.length >= 12
    && String.fromCharCode(...bytes.slice(4, 8)) === "ftyp"
    && /^(avif|avis|heic|heix|hevc|mif1|msf1)$/.test(
      String.fromCharCode(...bytes.slice(8, 12))
    )
  ) {
    return true;
  }

  const text = new TextDecoder().decode(bytes).replace(/^\uFEFF/, "").trimStart();
  return /^<svg(?:\s|>)/i.test(text)
    || (/^<\?xml[\s\S]{0,300}<svg(?:\s|>)/i.test(text));
}

export async function inspectLocalFile(file: File): Promise<LocalFileCheck> {
  if (file.size === 0) {
    return { valid: false, error: "Empty file." };
  }
  if (file.size > MAX_LOCAL_FILE_BYTES) {
    return { valid: false, error: "File exceeds the 50 MB limit." };
  }

  try {
    const header = await file.slice(0, 512).arrayBuffer();
    if (!isImageSignature(new Uint8Array(header))) {
      return { valid: false, error: "Not an image." };
    }
    return { valid: true };
  } catch {
    return { valid: false, error: "Could not read this file." };
  }
}
