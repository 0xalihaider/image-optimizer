import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import type { JobSettings } from "@image-optimizer/shared";
import { processImage } from "./process.js";
import { writeImage } from "./write.js";

const temporaryDirectories: string[] = [];

async function createTemporaryDirectory(): Promise<string> {
  const directory = path.join(process.cwd(), ".test-artifacts", randomUUID());
  await mkdir(directory, { recursive: true });
  temporaryDirectories.push(directory);
  return directory;
}

function settings(overrides: Partial<JobSettings> = {}): JobSettings {
  return {
    format: "png",
    fit: "inside",
    quality: 80,
    allowUpscale: false,
    background: "#ffffff",
    filenamePattern: "original",
    destination: { mode: "subfolder", existing: "merge" },
    ...overrides
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  );
});

describe("processImage", () => {
  it("resizes to fit inside the requested dimensions without changing aspect ratio", async () => {
    const input = await sharp({
      create: {
        width: 400,
        height: 300,
        channels: 3,
        background: "#336699"
      }
    }).jpeg().toBuffer();

    const result = await processImage(input, settings({
      width: 100,
      height: 100,
      fit: "inside"
    }));

    expect(result.info).toMatchObject({ width: 100, height: 75, format: "png" });
  });

  it("does not upscale images when allowUpscale is false", async () => {
    const input = await sharp({
      create: {
        width: 50,
        height: 50,
        channels: 4,
        background: "#123456"
      }
    }).png().toBuffer();

    const result = await processImage(input, settings({
      width: 100,
      height: 100,
      format: "png"
    }));

    expect(result.info).toMatchObject({ width: 50, height: 50 });
  });

  it("flattens transparency onto the configured JPEG background", async () => {
    const input = await sharp({
      create: {
        width: 2,
        height: 2,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 }
      }
    }).png().toBuffer();

    const result = await processImage(input, settings({
      format: "jpeg",
      background: "#ffffff"
    }));
    const pixel = await sharp(result.data).raw().toBuffer();

    expect(result.info.format).toBe("jpeg");
    expect([...pixel.subarray(0, 3)].every((channel) => channel >= 250)).toBe(true);
  });

  it("keeps the first frame and warns when processing an animation as JPEG", async () => {
    const animatedGif = Buffer.from(
      "47494638396101000100800000000000ffffff21f90400010000002c000000000100010000020244010021f90400010000002c00000000010001000002024c01003b",
      "hex"
    );

    const result = await processImage(animatedGif, settings({ format: "jpeg" }));

    expect(result.info.format).toBe("jpeg");
    expect(result.warnings).toContain("Animation removed");
  });

  it("removes animation from animated WebP when encoding a single-frame format", async () => {
    const animatedGif = Buffer.from(
      "47494638396101000100800000000000ffffff21f90400010000002c000000000100010000020244010021f90400010000002c00000000010001000002024c01003b",
      "hex"
    );
    const animatedWebp = await sharp(animatedGif, { animated: true })
      .webp()
      .toBuffer();
    const result = await processImage(animatedWebp, settings({ format: "jpeg" }));

    expect(result.info.format).toBe("jpeg");
    expect(result.warnings).toContain("Animation removed");
  });

  it("derives the missing dimension from the input aspect ratio", async () => {
    const input = await sharp({
      create: {
        width: 400,
        height: 200,
        channels: 3,
        background: "#336699"
      }
    }).png().toBuffer();

    const result = await processImage(input, settings({ width: 80 }));

    expect(result.info).toMatchObject({ width: 80, height: 40 });
  });

  it("derives width when only the height is provided", async () => {
    const input = await sharp({
      create: {
        width: 400,
        height: 200,
        channels: 3,
        background: "#336699"
      }
    }).png().toBuffer();

    const result = await processImage(input, settings({ height: 60 }));

    expect(result.info).toMatchObject({ width: 120, height: 60 });
  });

  it("processes a CMYK JPEG into the requested output format", async () => {
    const input = await sharp(Buffer.from([
      0, 0, 0, 0,
      0, 255, 0, 0,
      255, 0, 0, 0,
      0, 0, 255, 0
    ]), {
      raw: { width: 2, height: 2, channels: 4 }
    })
      .toColourspace("cmyk")
      .jpeg()
      .toBuffer();

    const result = await processImage(input, settings({ format: "webp" }));

    expect(result.info).toMatchObject({ width: 2, height: 2, format: "webp" });
  });

  it("derives dimensions after applying EXIF rotation", async () => {
    const input = await sharp({
      create: {
        width: 4,
        height: 2,
        channels: 3,
        background: "#123456"
      }
    })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();

    const result = await processImage(input, settings({
      width: 80,
      allowUpscale: true
    }));

    expect(result.info).toMatchObject({ width: 80, height: 160 });
  });

  it("reports when encoded output is larger than the input", async () => {
    const pixels = Buffer.alloc(32 * 32 * 3);
    for (let index = 0; index < pixels.length; index += 1) {
      pixels[index] = (index * 47 + Math.floor(index / 3) * 29) % 256;
    }
    const input = await sharp(pixels, {
      raw: { width: 32, height: 32, channels: 3 }
    }).jpeg({ quality: 10 }).toBuffer();

    const result = await processImage(input, settings({ format: "png" }));

    expect(result.warnings).toContain("Output is larger than input");
  });

  it("applies EXIF orientation before resizing and strips metadata", async () => {
    const input = await sharp({
      create: {
        width: 4,
        height: 2,
        channels: 3,
        background: "#123456"
      }
    })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();

    const result = await processImage(input, settings());
    const outputMetadata = await sharp(result.data).metadata();

    expect(result.info).toMatchObject({ width: 2, height: 4 });
    expect(outputMetadata.orientation).toBeUndefined();
  });

  it("normalizes undecodable input to the unsupported-format error", async () => {
    await expect(processImage(Buffer.from("not an image"), settings()))
      .rejects.toThrow("Unsupported image format");
  });

  it("rejects zero-byte input as an unsupported image", async () => {
    await expect(processImage(Buffer.alloc(0), settings()))
      .rejects.toThrow("Unsupported image format");
  });

  it.each([
    ["HEIC", Buffer.from("0000001866747970686569630000000068656963", "hex")],
    ["PSD", Buffer.from("3842505300010000000000000000000000000000000000000000", "hex")]
  ])("returns an unsupported-format error for undecodable %s input", async (_format, input) => {
    await expect(processImage(input, settings()))
      .rejects.toThrow("Unsupported image format");
  });

  it("rejects images over the 100 megapixel input limit", async () => {
    const oversizedSvg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="10001" height="10000"/>'
    );

    await expect(processImage(oversizedSvg, settings()))
      .rejects.toThrow("Image exceeds the 100 megapixel input limit.");
  });
});

describe("writeImage", () => {
  it("writes a sanitized original filename and adds a suffix on collision", async () => {
    const outputDir = await createTemporaryDirectory();
    const data = Buffer.from("image-data");

    const first = await writeImage(outputDir, "../unsafe name.jpg", data, "webp", "original");
    const second = await writeImage(outputDir, "../unsafe name.jpg", data, "webp", "original");

    expect(first.fileName).toBe("unsafe-name.webp");
    expect(second.fileName).toBe("unsafe-name-2.webp");
    expect(await readFile(second.outputPath)).toEqual(data);
  });

  it("writes numbered filenames using a sanitized prefix", async () => {
    const outputDir = await createTemporaryDirectory();
    const result = await writeImage(
      outputDir,
      "source.png",
      Buffer.from("image-data"),
      "png",
      { type: "numbered", prefix: "../mugs images" },
      7
    );

    expect(result.fileName).toBe("mugs-images-007.png");
  });

  it("replaces a matching file when overwrite is explicitly selected", async () => {
    const outputDir = await createTemporaryDirectory();
    const first = await writeImage(
      outputDir,
      "product.jpg",
      Buffer.from("old-image"),
      "webp",
      "original"
    );
    const second = await writeImage(
      outputDir,
      "product.jpg",
      Buffer.from("new-image"),
      "webp",
      "original",
      1,
      true
    );

    expect(second.fileName).toBe(first.fileName);
    await expect(readFile(second.outputPath)).resolves.toEqual(Buffer.from("new-image"));
  });

  it("refuses to overwrite a symlink in the output directory", async () => {
    const outputDir = await createTemporaryDirectory();
    const outsideDir = await createTemporaryDirectory();
    const outsideFile = path.join(outsideDir, "important.webp");
    await writeFile(outsideFile, "preserve");
    await symlink(outsideFile, path.join(outputDir, "important.webp"));

    await expect(writeImage(
      outputDir,
      "important.jpg",
      Buffer.from("replacement"),
      "webp",
      "original",
      1,
      true
    )).rejects.toThrow("Cannot overwrite a non-file output path.");
    await expect(readFile(outsideFile, "utf8")).resolves.toBe("preserve");
  });

  it("preserves Unicode names and safely truncates long filename components", async () => {
    const outputDir = await createTemporaryDirectory();
    const unicode = await writeImage(
      outputDir,
      "मग 1.png",
      Buffer.from("image-data"),
      "webp",
      "original"
    );
    const longName = await writeImage(
      outputDir,
      `${"a".repeat(300)}.png`,
      Buffer.from("image-data"),
      "png",
      "original"
    );

    expect(unicode.fileName).toBe("मग-1.webp");
    expect(Buffer.byteLength(path.basename(longName.outputPath))).toBeLessThanOrEqual(255);
    await expect(readFile(unicode.outputPath)).resolves.toEqual(Buffer.from("image-data"));
  });
});
