# Image Fetch & Compress Tool: Requirements

## 1. Overview

A Node.js tool with a GUI that takes a batch of images, either from hosted URLs (Unsplash, Pexels, etc.) or from the local disk, resizes and compresses them, converts them to a chosen format, and saves them into a named output folder.

**Example:** collect 20 mug photos from Unsplash links, convert them to WebP at a maximum of 800x800, and save them to `<project folder>/mugs-images/`.

## 2. Goals and Non-Goals

**Goals**
- One simple screen to go from a list of images to optimized output files.
- Two input modes (URLs and local files) that share a single processing pipeline.
- A batch that keeps going when individual images fail, with a clear report at the end.

**Non-Goals (v1)**
- Image editing (cropping by hand, filters, watermarks).
- Accounts, cloud storage, or hosting.
- Scraping web pages for images (only direct image URLs are supported).

## 3. Users

A single developer or content creator running the tool locally on their own machine.

## 4. Tech Stack

| Concern | Choice |
|---|---|
| Runtime | Node.js (LTS) |
| Image processing | `sharp` |
| Downloading | built-in `fetch` / `undici` |
| Concurrency | `p-limit` |
| Server | Express (or Fastify) |
| UI | React (TSX), served by the local server |
| Progress updates | Server-Sent Events |
| Validation | `zod` |

The UI is a local web app opened at `localhost`. Because browsers cannot return an absolute folder path, the project folder is entered as a text field (with a recent-paths dropdown). If a native folder dialog is wanted later, the UI layer can be wrapped in Electron without changing the pipeline.

## 5. Functional Requirements

### 5.1 Mode selection
- **FR-1** A toggle switches between **URL mode** and **Local mode**.
- **FR-2** All settings below are shared by both modes.

### 5.2 Output location
- **FR-3** The user enters a **Project folder** (absolute path) where outputs are saved.
- **FR-4** The user enters an **Output folder name** (e.g. `mugs-images`). The final path is `<project folder>/<output folder name>/`.
- **FR-5** The output folder name is sanitized (invalid characters removed, no path separators, no `..`, no reserved names).
- **FR-6** If the output folder already exists, the user chooses: **overwrite**, **add to it (skip existing names)**, or **create a new numbered folder** (`mugs-images-2`).
- **FR-7** The project folder is validated before running: it exists, is a directory, and is writable.
- **FR-7a** Output destination is a strict choice: a named subfolder, the project folder directly, or a temporary download bundle.
- **FR-7b** Direct output resolves filename collisions by renaming, overwriting, or skipping; direct writes to the filesystem root, system directories, and the user's home directory are refused.
- **FR-7c** Download output is stored in a server-managed per-job directory, never in a client-provided path, and is delivered as a streamed ZIP.

### 5.3 URL mode
- **FR-8** The user pastes multiple links into a textarea, one per line. A JSON array of strings is also accepted.
- **FR-9** Input is parsed into an array of URLs, shown as a list with a status per row.
- **FR-10** Parsing trims whitespace, drops empty lines, flags invalid URLs, and removes exact duplicates (reporting how many were removed).
- **FR-11** Only `http` and `https` URLs are accepted.
- **FR-12** Each row can be removed before generating.

### 5.4 Local mode
- **FR-13** The user selects images by drag-and-drop or a file picker (multiple files).
- **FR-14** Selected files appear in the same list as URL mode, with name and size.
- **FR-15** Files that are not images, are empty, or are unreadable are flagged and skipped.

### 5.5 Processing settings
- **FR-16** **Output format:** AVIF, WebP, JPEG, PNG, and **Keep original**.
- **FR-17** **Width** and **Height** in pixels. Either may be left blank; the missing value is derived from the aspect ratio.
- **FR-18** **Fit mode:** `inside` (default, keeps aspect ratio, fits within the box), `cover` (fills the box, crops), `contain` (fits within the box, padded).
- **FR-19** **Upscaling is off by default.** Images smaller than the target keep their size, with an optional "allow upscale" toggle.
- **FR-20** **Quality** slider (1 to 100) with per-format defaults (WebP 80, AVIF 60, JPEG 80).
- **FR-21** **Background color** used when flattening transparency (e.g. PNG to JPEG) or padding in `contain` mode. Default white.
- **FR-22** **Filename pattern:** `original`, or `prefix-001` numbering (prefix configurable, default is the output folder name).
- **FR-23** Metadata (EXIF, etc.) is stripped by default, after auto-rotating based on EXIF orientation.

### 5.6 Generation
- **FR-24** A **Generate images** button starts the run and is disabled while a run is active.
- **FR-25** Each image goes through: acquire bytes, validate, resize, encode, write, report.
- **FR-26** The UI shows overall progress and a per-image status (queued, downloading, processing, done, failed, skipped).
- **FR-27** A failure on one image never stops the batch.
- **FR-28** The user can **cancel** a run. Files already written are kept, and the report states how many were completed.

### 5.7 Results
- **FR-29** After a run, a summary shows: succeeded, failed, skipped, total input size, total output size, and percentage saved.
- **FR-30** Each failure shows its reason (e.g. "HTTP 404", "Not an image", "Timed out").
- **FR-31** A **Retry failed** button re-runs only the failed items.
- **FR-32** An **Open output folder** button opens the result in the system file manager.
- **FR-33** A `report.json` listing each input, its output file, sizes, and status is written into the output folder.
- **FR-33a** Subfolder destinations always get `report.json`; direct destinations only get a uniquely named report when explicitly enabled; download destinations do not persist a report.
- **FR-33b** Per-job file APIs expose only final files recorded on that job's items; listing, download, ZIP, and deletion never accept filesystem paths from the client.
- **FR-33c** Temporary download files and retained job records expire 30 minutes after completion, are cleared at server startup and exit, and can be deleted earlier through the job API. Download files live under the OS temporary directory at `image-tool/`.

### 5.8 Convenience
- **FR-34** The last used settings and recent project folders are remembered between sessions.
- **FR-35** The batch lifecycle is `idle -> ready -> running -> finished` or `cancelled`. Starting a new batch clears inputs, results, job ID, summary, and progress while preserving settings and destination choices.
- **FR-36** Adding input after a finished or cancelled batch starts a clean batch first. Input cannot be added while a batch is running.
- **FR-37** URL and Local modes maintain isolated input lists. Input items are never persisted; only settings, recent project folders, and the last destination mode may be persisted.
- **FR-38** The user chooses one output destination:
  - **Project subfolder:** project folder plus a sanitized output folder name; existing behavior is overwrite, merge, or new numbered folder.
  - **Project folder:** save files directly in the selected folder; existing filenames can be renamed, overwritten, or skipped. Dangerous targets such as filesystem roots and system directories are rejected.
  - **Download results:** save files temporarily under the job ID and provide individual downloads and a streamed ZIP.
- **FR-39** Download-result files are served only by job ID and unique output filename, expire 30 minutes after completion, and are cleaned up on server startup and process exit.

## 6. Download Rules (URL mode)

- **DR-1** Concurrency of 4 downloads at a time (configurable).
- **DR-2** Timeout of 20 seconds per request.
- **DR-3** Up to 2 retries with exponential backoff on network errors, 5xx, and 429 (respecting `Retry-After` when present).
- **DR-4** Follow up to 5 redirects.
- **DR-5** Send a normal `User-Agent` header.
- **DR-6** Maximum file size of 50 MB, enforced while streaming (abort once the limit is passed).
- **DR-7** The file type is determined from the downloaded bytes (via `sharp` metadata), never from the URL extension or the `Content-Type` header alone. This matters because many image URLs have no extension.
- **DR-8** Responses that are HTML or other non-image content are rejected with a clear message (e.g. a page URL was pasted instead of an image URL).
- **DR-9** Requests to private or local network addresses (`localhost`, `127.0.0.1`, `192.168.x.x`, etc.) are blocked to prevent the tool being used for server-side request forgery.

## 7. Processing Rules

- **PR-1** Encoding concurrency is limited (default 2 to 3), since AVIF encoding is CPU-heavy.
- **PR-2** Input pixel count is capped (e.g. 100 megapixels) to protect memory.
- **PR-3** Animated GIF/WebP input converted to a still format keeps the first frame, and the report notes it. If the output is WebP or AVIF, animation may be preserved when enabled.
- **PR-4** Unsupported inputs (e.g. HEIC if the `sharp` build lacks support, RAW, PSD) fail with a clear "unsupported format" message rather than crashing.
- **PR-5** If an output file ends up larger than the input, it is still saved but flagged in the report (an option can skip it instead).
- **PR-6** Filename collisions get a numeric suffix (`mug`, `mug-2`) unless overwrite was chosen.

## 8. Non-Functional Requirements

- **NFR-1 Reliability:** one bad image, URL, or file never crashes the process.
- **NFR-2 Memory:** images are processed as streams or buffers one at a time per worker; memory stays bounded for batches of 500+ images.
- **NFR-3 Performance:** a batch of 50 typical web images to WebP completes in well under a minute on a normal laptop.
- **NFR-4 Security:** sanitize all paths, block SSRF targets, and bind the server to `127.0.0.1` only.
- **NFR-5 Privacy:** all processing happens locally; nothing is uploaded anywhere.
- **NFR-6 Portability:** works on Linux, macOS, and Windows (including long paths and non-ASCII filenames).
- **NFR-7 Usability:** the full workflow takes one screen; errors are shown in plain language next to the item they belong to.

## 9. Screen Layout

1. Mode toggle (URLs / Local files)
2. Project folder (text field with recent paths)
3. Output folder name
4. Input area (URL textarea or file drop zone) and the parsed list below it
5. Settings row: Format, Width, Height, Fit, Quality, Upscale, Background, Filename pattern
6. **Generate images** button
7. Progress panel, then results summary (retry failed, open folder)

## 10. API (local server)

| Method | Route | Purpose |
|---|---|---|
| `POST` | `/api/validate-paths` | Check project folder and folder name |
| `POST` | `/api/jobs` | Create a job (settings and URL list, or uploaded files) |
| `GET` | `/api/jobs/:id/events` | SSE stream of progress |
| `POST` | `/api/jobs/:id/cancel` | Cancel a running job |
| `POST` | `/api/jobs/:id/retry` | Retry failed items |
| `GET` | `/api/jobs/:id/files` | List final output filenames for a job |
| `GET` | `/api/jobs/:id/files/:fileName` | Download one final output belonging to a job |
| `GET` | `/api/jobs/:id/zip` | Stream a ZIP containing the job's final outputs |
| `GET` | `/api/jobs/:id/archive` | Backward-compatible alias for the ZIP endpoint |
| `DELETE` | `/api/jobs/:id/files` | Delete only the job's known output files |
| `DELETE` | `/api/jobs/:id` | Delete known outputs and forget the job |
| `POST` | `/api/open-folder` | Open the output folder in the file manager |
| `GET` | `/api/jobs/:id/files` | List downloadable result files |
| `GET` | `/api/jobs/:id/files/:name` | Download one result file |
| `GET` | `/api/jobs/:id/zip` | Stream all result files as a ZIP |
| `DELETE` | `/api/jobs/:id/files` | Delete temporary result files |

## 11. Suggested Project Structure

```
image-tool/
├─ server/
│  ├─ index.ts            # Express app
│  ├─ routes/             # jobs, paths
│  ├─ pipeline/
│  │  ├─ download.ts      # fetch with limits, retries, SSRF guard
│  │  ├─ process.ts       # sharp resize + encode
│  │  ├─ write.ts         # naming, collisions, report.json
│  │  └─ runJob.ts        # orchestration and concurrency
│  └─ utils/              # sanitize, parse URLs
├─ client/                # React UI
├─ shared/                # types and zod schemas
└─ package.json
```

## 12. Defaults Summary

| Setting | Default |
|---|---|
| Format | WebP |
| Fit | inside |
| Upscale | off |
| Quality | WebP 80, AVIF 60, JPEG 80 |
| Metadata | stripped, auto-rotated first |
| Download concurrency | 4 |
| Encode concurrency | 2 to 3 |
| Max file size | 50 MB |
| Retries | 2 with backoff |
| Existing folder | ask the user |

## 13. Milestones

1. **Core pipeline:** `process.ts` and `write.ts` working from a script with a few local files.
2. **URL downloading:** limits, retries, content validation, SSRF guard.
3. **Job runner:** concurrency, cancel, per-item results, `report.json`.
4. **Server API** with SSE progress.
5. **UI:** URL mode, settings, progress, results.
6. **Local mode** (upload and path handling).
7. **Polish:** retry failed, remembered settings, open folder, error messages.
8. **Testing** against the corner-case list below.

## 14. Corner Cases to Test

**Input and URLs**
- Empty lines, whitespace, non-URL text, duplicate URLs, `ftp://` or `file://` links.
- URL with no extension; URL that returns HTML (e.g. an Unsplash page URL instead of an image URL).
- JSON array pasted vs one-per-line; very large lists (500+).

**Downloading**
- Timeout, DNS failure, dropped connection, partial download.
- HTTP 403 (hotlink protection), 404, 429, 500.
- Redirect chains and loops; oversized files; local/private IP URLs.

**Image handling**
- HEIC, RAW, PSD, corrupt files, zero-byte files, wrong extension.
- Animated GIF/WebP; transparent PNG to JPEG; CMYK profiles.
- EXIF-rotated phone photos; extremely large resolutions.
- Image smaller than target size; only width or only height set.
- Output larger than the input.

**Filesystem**
- Existing output folder; filename collisions; invalid or reserved folder names; `../` in names.
- Subfolder/direct/download destination crossed with URL/local inputs; direct collision actions; dangerous direct folders; absent or expired download outputs; file routes requested with non-job paths.
- Missing or read-only project folder; full disk; long paths; spaces and non-ASCII characters.

**Run control**
- Cancel mid-run; double-click on Generate; retry after partial failure.
- Server restart mid-job.
- Finish a batch and add new inputs; results from the previous batch must not appear in the new batch.
- Refresh the page; no URL or Local input item is restored from storage.
- Switch URL/Local mode; each mode must display only its own input list.

**Output destinations**
- Direct-to-project-folder rename, overwrite, and skip behavior, including two inputs that resolve to the same output name.
- Reject filesystem roots and system folders as direct output targets.
- Download results in both URL and Local modes; individual file download, streamed ZIP uniqueness, unknown filenames and traversal attempts.
- Expire and clean temporary download files after 30 minutes, on server startup, and on process exit.
- Disk full or permission denied in direct mode fails only the affected item; the batch continues.
- Change destination after a finished run; prior result rows must not mix into the next batch.

## 15. Open Questions

1. **Decision (v1):** Local mode uploads selected files through the browser. The client checks file signatures and size, then uploads in batches of two (at most 50 MB per file) to bound memory; path-based access can be considered later.
2. Should multiple output sizes per image (e.g. thumbnail and full) be in v1? Default: no.
3. Should subfolders be scanned recursively when a local folder is chosen? Default: no.
4. Is a desktop wrapper (Electron) needed, for a native folder dialog? Default: no for v1.
