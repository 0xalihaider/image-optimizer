import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Agent, fetch as undiciFetch } from "undici";
import type { Response as UndiciResponse } from "undici";
import sharp from "sharp";

const TIMEOUT_MS = 20_000;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MAX_RETRIES = 2;
const MAX_RETRY_AFTER_MS = TIMEOUT_MS;

type DownloadOptions = { signal: AbortSignal };
type FetchFunction = typeof undiciFetch;
type LookupAll = (hostname: string) => Promise<LookupAddress[]>;

interface DownloaderDependencies {
  lookupAll: LookupAll;
  fetch: FetchFunction;
  allowLocalhostForTests: boolean;
  timeoutMs: number;
}

class DownloadError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = "DownloadError";
  }
}

function isPrivateIPv4(address: string): boolean {
  const octets = address.split(".").map(Number);
  const [first, second] = octets;

  return first === 0
    || first === 10
    || first === 127
    || (first === 169 && second === 254)
    || (first === 172 && second! >= 16 && second! <= 31)
    || (first === 192 && second === 168)
    || (first === 192 && second === 0)
    || (first === 198 && (second === 18 || second === 19 || second === 51))
    || (first === 203 && second === 0 && octets[2] === 113)
    || (first === 100 && second! >= 64 && second! <= 127)
    || first! >= 224;
}

function expandIPv6(address: string): number[] | undefined {
  const normalized = address.toLowerCase().split("%")[0]!;
  const compressedParts = normalized.split("::");
  if (compressedParts.length > 2) {
    return undefined;
  }

  const parsePart = (part: string): number[] | undefined => {
    if (!part) {
      return [];
    }

    const groups: number[] = [];
    for (const component of part.split(":")) {
      if (component.includes(".")) {
        if (isIP(component) !== 4) {
          return undefined;
        }
        const octets = component.split(".").map(Number);
        groups.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
        continue;
      }

      if (!/^[\da-f]{1,4}$/i.test(component)) {
        return undefined;
      }
      groups.push(Number.parseInt(component, 16));
    }
    return groups;
  };

  const before = parsePart(compressedParts[0]!);
  const after = parsePart(compressedParts[1] ?? "");
  if (!before || !after) {
    return undefined;
  }

  if (compressedParts.length === 1) {
    return before.length === 8 ? before : undefined;
  }

  const missingGroups = 8 - before.length - after.length;
  if (missingGroups < 1) {
    return undefined;
  }
  return [...before, ...Array<number>(missingGroups).fill(0), ...after];
}

function isPrivateIPv6(address: string): boolean {
  const groups = expandIPv6(address);
  if (!groups) {
    return true;
  }

  const first = groups[0]!;
  const isGlobalUnicast = (first & 0xe000) === 0x2000;
  if (
    !isGlobalUnicast
    || groups.every((group) => group === 0)
    || (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1)
    || (first & 0xfe00) === 0xfc00
    || (first & 0xffc0) === 0xfe80
    || (first & 0xff00) === 0xff00
  ) {
    return true;
  }

  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    const mappedIPv4 = `${groups[6]! >> 8}.${groups[6]! & 0xff}.${groups[7]! >> 8}.${groups[7]! & 0xff}`;
    return isPrivateIPv4(mappedIPv4);
  }

  return false;
}

function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  return family === 4
    ? isPrivateIPv4(address)
    : family === 6
      ? isPrivateIPv6(address)
      : true;
}

function assertSafeAddress(address: string, allowLocalhostForTests: boolean): void {
  if (
    allowLocalhostForTests
    && (address === "127.0.0.1" || address === "::1")
  ) {
    return;
  }
  if (isPrivateAddress(address)) {
    throw new DownloadError("Blocked: URL points to a private network address");
  }
}

function assertSafeUrl(url: URL): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new DownloadError("Only HTTP and HTTPS URLs are allowed");
  }
  if (url.username || url.password) {
    throw new DownloadError("URL credentials are not allowed");
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function isHtmlResponse(response: UndiciResponse, input: Buffer): boolean {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("text/html")) {
    return true;
  }

  const prefix = input.subarray(0, 512).toString("utf8").replace(/^\uFEFF/, "").trimStart();
  return /^<(?:!doctype\s+html|html|head|body)\b/i.test(prefix);
}

function getRetryAfterMs(value: string | null): number | undefined {
  if (!value) {
    return undefined;
  }

  const seconds = Number(value);
  const parsedDate = Number.isFinite(seconds)
    ? Date.now() + Math.max(0, seconds) * 1000
    : Date.parse(value);
  if (!Number.isFinite(parsedDate)) {
    return undefined;
  }
  return Math.min(Math.max(0, parsedDate - Date.now()), MAX_RETRY_AFTER_MS);
}

function throwForHttpStatus(response: UndiciResponse): never {
  if (response.status === 403) {
    throw new DownloadError(
      "HTTP 403: the server blocked the request (hotlink protection?)"
    );
  }
  if (response.status === 404) {
    throw new DownloadError("HTTP 404: image not found");
  }
  throw new DownloadError(`HTTP ${response.status}: request failed`);
}

async function readLimitedBody(response: UndiciResponse, signal: AbortSignal): Promise<Buffer> {
  if (!response.body) {
    throw new DownloadError("This URL returned an empty response");
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      if (signal.aborted) {
        throw signal.reason;
      }
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      totalBytes += value.byteLength;
      if (totalBytes > MAX_FILE_BYTES) {
        await reader.cancel();
        throw new DownloadError("File too large (limit 50 MB)");
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    if (error instanceof DownloadError) {
      throw error;
    }
    if (signal.aborted) {
      throw signal.reason;
    }
    throw new DownloadError("Network error while downloading image", true);
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes);
}

function lookupWithSignal(
  lookupAll: LookupAll,
  hostname: string,
  signal: AbortSignal
): Promise<LookupAddress[]> {
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }

  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });

    lookupAll(hostname).then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

function createPinnedLookup(
  lookupAll: LookupAll,
  signal: AbortSignal,
  allowLocalhostForTests: boolean
): LookupFunction {
  return (hostname, options, callback) => {
    void lookupWithSignal(lookupAll, hostname, signal).then((addresses) => {
      if (signal.aborted) {
        callback(new Error("Request aborted"), "", 0);
        return;
      }
      if (addresses.length === 0) {
        callback(new Error("Hostname did not resolve"), "", 0);
        return;
      }

      try {
        for (const entry of addresses) {
          const localTestHost = allowLocalhostForTests
            && hostname.toLowerCase() === "localhost"
            && (entry.address === "127.0.0.1" || entry.address === "::1");
          assertSafeAddress(entry.address, localTestHost);
        }
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)), "", 0);
        return;
      }

      const requestedFamily = options.family ?? 0;
      const selected = addresses.find(
        (entry) => requestedFamily === 0 || entry.family === requestedFamily
      );
      if (!selected) {
        callback(new Error("No address found for requested IP family"), "", 0);
      } else if (options.all) {
        callback(null, [{ address: selected.address, family: selected.family }]);
      } else {
        callback(null, selected.address, selected.family);
      }
    }).catch((error: unknown) => {
      callback(error instanceof Error ? error : new Error(String(error)), "", 0);
    });
  };
}

async function validateHostname(
  hostname: string,
  lookupAll: LookupAll,
  signal: AbortSignal,
  allowLocalhostForTests: boolean
): Promise<void> {
  const normalizedHostname = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    normalizedHostname === "localhost"
    || normalizedHostname.endsWith(".localhost")
  ) {
    if (allowLocalhostForTests && normalizedHostname === "localhost") {
      return;
    }
    throw new DownloadError("Blocked: URL points to a private network address");
  }

  if (isIP(normalizedHostname)) {
    assertSafeAddress(normalizedHostname, false);
    return;
  }

  let addresses: LookupAddress[];
  try {
    addresses = await lookupWithSignal(lookupAll, normalizedHostname, signal);
  } catch {
    throw new DownloadError("Unable to resolve image host", true);
  }
  if (addresses.length === 0) {
    throw new DownloadError("Unable to resolve image host");
  }
  for (const entry of addresses) {
    assertSafeAddress(entry.address, allowLocalhostForTests);
  }
}

async function requestWithRedirects(
  startUrl: URL,
  signal: AbortSignal,
  dependencies: DownloaderDependencies
): Promise<{ response: UndiciResponse; agent: Agent }> {
  let currentUrl = startUrl;

  for (let redirectCount = 0; ; redirectCount += 1) {
    assertSafeUrl(currentUrl);
    await validateHostname(
      currentUrl.hostname,
      dependencies.lookupAll,
      signal,
      dependencies.allowLocalhostForTests
    );
    if (signal.aborted) {
      throw signal.reason;
    }

    const agent = new Agent({
      connect: {
        lookup: createPinnedLookup(
          dependencies.lookupAll,
          signal,
          dependencies.allowLocalhostForTests
        )
      }
    });

    try {
      const response = await dependencies.fetch(currentUrl, {
        dispatcher: agent,
        redirect: "manual",
        signal,
        headers: {
          "user-agent": "ImageOptimizer/1.0 (+local image processing tool)",
          accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8"
        }
      });

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (!location) {
          throw new DownloadError("Redirect response did not include a location");
        }
        if (redirectCount >= MAX_REDIRECTS) {
          throw new DownloadError("Too many redirects");
        }

        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new DownloadError("Redirect URL is invalid");
        }
        assertSafeUrl(nextUrl);
        await validateHostname(
          nextUrl.hostname,
          dependencies.lookupAll,
          signal,
          dependencies.allowLocalhostForTests
        );
        await agent.close();
        currentUrl = nextUrl;
        continue;
      }

      if (response.status === 429 || response.status >= 500) {
        const retryAfterMs = getRetryAfterMs(response.headers.get("retry-after"));
        await response.body?.cancel();
        throw new DownloadError(
          `HTTP ${response.status}: request failed`,
          true,
          retryAfterMs
        );
      }

      if (!response.ok) {
        await response.body?.cancel();
        throwForHttpStatus(response);
      }

      const contentLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(contentLength) && contentLength > MAX_FILE_BYTES) {
        await response.body?.cancel();
        throw new DownloadError("File too large (limit 50 MB)");
      }

      return { response, agent };
    } catch (error) {
      await agent.close();
      throw error;
    }
  }
}

async function downloadWithDependencies(
  url: string,
  opts: DownloadOptions,
  dependencies: DownloaderDependencies
): Promise<Buffer> {
  let initialUrl: URL;
  try {
    initialUrl = new URL(url);
  } catch {
    throw new DownloadError("Invalid image URL");
  }
  assertSafeUrl(initialUrl);

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    const timeoutSignal = AbortSignal.timeout(dependencies.timeoutMs);
    const signal = AbortSignal.any([opts.signal, timeoutSignal]);
    try {
      const { response, agent } = await requestWithRedirects(
        initialUrl,
        signal,
        dependencies
      );
      let buffer: Buffer;
      try {
        buffer = await readLimitedBody(response, signal);

        let metadata: sharp.Metadata;
        try {
          metadata = await sharp(buffer, {
            limitInputPixels: 100_000_000,
            pages: 1
          }).metadata();
        } catch {
          if (isHtmlResponse(response, buffer)) {
            throw new DownloadError(
              "This URL returned a web page, not an image. Use the direct image link."
            );
          }
          throw new DownloadError("Unsupported image format");
        }

        if (!metadata.format || !metadata.width || !metadata.height) {
          throw new DownloadError("Unsupported image format");
        }
        return buffer;
      } finally {
        await agent.close();
      }
    } catch (error) {
      if (timeoutSignal.aborted && !opts.signal.aborted) {
        throw new DownloadError(
          `Timed out after ${dependencies.timeoutMs / 1000}s`
        );
      }
      if (opts.signal.aborted) {
        throw opts.signal.reason ?? new Error("Download aborted");
      }

      if (error instanceof DownloadError && !error.retryable) {
        throw error;
      }
      if (isAbortError(error)) {
        throw new DownloadError(
          `Timed out after ${dependencies.timeoutMs / 1000}s`
        );
      }
      if (attempt === MAX_RETRIES) {
        throw error instanceof DownloadError
          ? error
          : error;
      }

      const retryAfterMs = error instanceof DownloadError
        ? error.retryAfterMs
        : undefined;
      const backoffMs = retryAfterMs ?? 250 * (2 ** attempt);
      await delay(backoffMs, undefined, { signal: opts.signal }).catch((delayError: unknown) => {
        throw opts.signal.reason ?? delayError;
      });
    }
  }

  throw new Error("Download retry loop ended unexpectedly");
}

const defaultDependencies: DownloaderDependencies = {
  lookupAll: (hostname) => dnsLookup(hostname, { all: true, verbatim: true }),
  fetch: undiciFetch,
  allowLocalhostForTests: false,
  timeoutMs: TIMEOUT_MS
};

export async function downloadImage(
  url: string,
  opts: DownloadOptions
): Promise<Buffer> {
  return downloadWithDependencies(url, opts, defaultDependencies);
}

export function createDownloaderForTests(
  timeoutMs = 2_000,
  overrides: Partial<Pick<DownloaderDependencies, "lookupAll" | "fetch">> = {}
): (
  url: string,
  opts: DownloadOptions
) => Promise<Buffer> {
  return (url, opts) => downloadWithDependencies(url, opts, {
    lookupAll: overrides.lookupAll ?? (async (hostname) => {
      if (hostname === "localhost") {
        return [{ address: "127.0.0.1", family: 4 }];
      }
      return dnsLookup(hostname, { all: true, verbatim: true });
    }),
    fetch: overrides.fetch ?? undiciFetch,
    allowLocalhostForTests: true,
    timeoutMs
  });
}
