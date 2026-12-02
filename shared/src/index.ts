import { z } from "zod";

const SubfolderDestinationSchema = z.object({
  mode: z.literal("subfolder"),
  projectFolder: z.string().trim().min(1).optional(),
  outputFolderName: z.string().trim().min(1).optional(),
  existing: z.enum(["overwrite", "merge", "newNumbered"])
}).strict();

const DirectDestinationSchema = z.object({
  mode: z.literal("direct"),
  projectFolder: z.string().trim().min(1).optional(),
  existing: z.enum(["rename", "overwrite", "skip"]),
  writeReport: z.boolean()
}).strict();

const DownloadDestinationSchema = z.object({
  mode: z.literal("download")
}).strict();

export const DestinationSchema = z.discriminatedUnion("mode", [
  SubfolderDestinationSchema,
  DirectDestinationSchema,
  DownloadDestinationSchema
]);

export type Destination = z.infer<typeof DestinationSchema>;

const JobSettingsFieldsSchema = z.object({
  format: z.enum(["avif", "webp", "jpeg", "png", "original"]),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  fit: z.enum(["inside", "cover", "contain"]),
  quality: z.number().int().min(1).max(100).optional(),
  allowUpscale: z.boolean(),
  background: z.string().trim().min(1).max(100),
  filenamePattern: z.union([
    z.literal("original"),
    z.object({
      type: z.literal("numbered"),
      prefix: z.string().trim().min(1).max(100)
    }).strict()
  ]),
  destination: DestinationSchema
}).strict();

export const JobSettingsSchema = z.preprocess((value) => {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
  ) {
    return value;
  }
  const legacy = value as Record<string, unknown>;
  const normalized = { ...legacy };
  if ("destination" in legacy) {
    delete normalized.existingFolderBehavior;
    return normalized;
  }
  if (!("existingFolderBehavior" in legacy)) {
    return value;
  }
  delete normalized.existingFolderBehavior;
  normalized.destination = {
    mode: "subfolder",
    existing: legacy.existingFolderBehavior === "new" ? "newNumbered" : legacy.existingFolderBehavior
  };
  return normalized;
}, JobSettingsFieldsSchema);

export type JobSettings = z.infer<typeof JobSettingsSchema>;

export const JobItemSchema = z.object({
  id: z.string().trim().min(1),
  source: z.string().trim().min(1),
  status: z.enum([
    "queued",
    "downloading",
    "processing",
    "done",
    "failed",
    "skipped"
  ]),
  error: z.string().optional(),
  inputBytes: z.number().int().nonnegative().optional(),
  outputBytes: z.number().int().nonnegative().optional(),
  outputPath: z.string().optional()
}).strict();

export type JobItem = z.infer<typeof JobItemSchema>;

export const ProgressEventSchema = z.object({
  jobId: z.string().trim().min(1),
  type: z.enum(["progress", "item", "complete", "cancelled"]),
  completed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  item: JobItemSchema.optional()
}).strict().refine((event) => event.completed <= event.total, {
  message: "completed cannot exceed total",
  path: ["completed"]
});

export type ProgressEvent = z.infer<typeof ProgressEventSchema>;

export type Placeholder = {
  readonly placeholder?: never;
};
