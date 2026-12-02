import {
  JobSettingsSchema,
  type JobSettings
} from "@image-optimizer/shared";
import sharp from "sharp";

const MAX_INPUT_PIXELS = 100_000_000;

const QUALITY_DEFAULTS = {
  avif: 60,
  webp: 80,
  jpeg: 80,
  png: 100
} as const;

const OUTPUT_FORMATS = ["avif", "webp", "jpeg", "png"] as const;
type OutputFormat = (typeof OUTPUT_FORMATS)[number];

export interface ProcessedImage {
  data: Buffer;
  info: {
    width: number;
    height: number;
    format: string;
    bytes: number;
  };
  warnings: string[];
}

function isOutputFormat(format: string): format is OutputFormat {
  return OUTPUT_FORMATS.includes(format as OutputFormat);
}

function getOutputFormat(
  requestedFormat: JobSettings["format"],
  inputFormat: string
): OutputFormat {
  const format = requestedFormat === "original" ? inputFormat : requestedFormat;
  if (!isOutputFormat(format)) {
    throw new Error(`Unsupported image format: ${format}`);
  }
  return format;
}

function getResizeDimensions(
  width: number | undefined,
  height: number | undefined,
  sourceWidth: number,
  sourceHeight: number
): { width?: number; height?: number } {
  if (width !== undefined && height !== undefined) {
    return { width, height };
  }

  if (width !== undefined) {
    return {
      width,
      height: Math.max(1, Math.round((sourceHeight * width) / sourceWidth))
    };
  }

  if (height !== undefined) {
    return {
      width: Math.max(1, Math.round((sourceWidth * height) / sourceHeight)),
      height
    };
  }

  return {};
}

function getOrientedDimensions(metadata: sharp.Metadata): {
  width: number;
  height: number;
} {
  const width = metadata.width;
  const height = metadata.pageHeight ?? metadata.height;
  if (!width || !height) {
    throw new Error("Unsupported image format");
  }
  const swapsDimensions = [5, 6, 7, 8].includes(metadata.orientation ?? 0);

  return swapsDimensions
    ? { width: height, height: width }
    : { width, height };
}

export async function processImage(
  input: Buffer,
  settings: JobSettings
): Promise<ProcessedImage> {
  const validatedSettings = JobSettingsSchema.parse(settings);
  let metadata: sharp.Metadata;

  try {
    metadata = await sharp(input, {
      limitInputPixels: MAX_INPUT_PIXELS,
      pages: 1,
      page: 0
    }).metadata();
  } catch (error) {
    if (
      error instanceof Error
      && /pixel limit|exceeds.*limit/i.test(error.message)
    ) {
      throw new Error("Image exceeds the 100 megapixel input limit.");
    }
    throw new Error("Unsupported image format");
  }

  if (
    !metadata.width
    || !metadata.height
    || metadata.width * (metadata.pageHeight ?? metadata.height) > MAX_INPUT_PIXELS
  ) {
    throw new Error("Image exceeds the 100 megapixel input limit.");
  }

  if (!metadata.format) {
    throw new Error("Unsupported image format");
  }

  const outputFormat = getOutputFormat(validatedSettings.format, metadata.format);
  const sourceDimensions = getOrientedDimensions(metadata);
  const dimensions = getResizeDimensions(
    validatedSettings.width,
    validatedSettings.height,
    sourceDimensions.width,
    sourceDimensions.height
  );
  const warnings: string[] = [];

  if ((metadata.pages ?? 1) > 1) {
    warnings.push("Animation removed");
  }

  try {
    let pipeline = sharp(input, {
      limitInputPixels: MAX_INPUT_PIXELS,
      pages: 1,
      page: 0
    })
      .rotate()
      .resize({
        ...dimensions,
        fit: validatedSettings.fit,
        withoutEnlargement: !validatedSettings.allowUpscale,
        background: validatedSettings.background
      });

    if (outputFormat === "jpeg") {
      pipeline = pipeline.flatten({ background: validatedSettings.background });
    }

    const quality = validatedSettings.quality
      ?? QUALITY_DEFAULTS[outputFormat];

    switch (outputFormat) {
      case "avif":
        pipeline = pipeline.avif({ quality });
        break;
      case "webp":
        pipeline = pipeline.webp({ quality });
        break;
      case "jpeg":
        pipeline = pipeline.jpeg({ quality });
        break;
      case "png":
        pipeline = pipeline.png({ quality });
        break;
    }

    const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });

    if (data.byteLength > input.byteLength) {
      warnings.push("Output is larger than input");
    }

    return {
      data,
      info: {
        width: info.width,
        height: info.height,
        format: info.format,
        bytes: info.size
      },
      warnings
    };
  } catch (error) {
    if (
      error instanceof Error
      && /unsupported|not a known file format|input buffer contains|heif/i.test(error.message)
    ) {
      throw new Error("Unsupported image format");
    }
    throw error;
  }
}
