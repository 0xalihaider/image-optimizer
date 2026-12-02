import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { createDownloaderForTests } from "./download.js";

const servers: Server[] = [];

async function startServer(
  handler: Parameters<typeof createServer>[0]
): Promise<{ server: Server; url: string }> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    server,
    url: `http://localhost:${address.port}`
  };
}

function activeSignal(): AbortSignal {
  return new AbortController().signal;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    })
  ));
});

describe("downloadImage", () => {
  it("downloads a valid image and recognizes it from its bytes", async () => {
    const image = await sharp({
      create: {
        width: 3,
        height: 2,
        channels: 3,
        background: "#3388aa"
      }
    }).png().toBuffer();
    const { url } = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(image);
    });

    await expect(createDownloaderForTests()(url, { signal: activeSignal() }))
      .resolves.toEqual(image);
  });

  it("returns the specified 404 error", async () => {
    const { url } = await startServer((_request, response) => {
      response.writeHead(404);
      response.end();
    });

    await expect(createDownloaderForTests()(url, { signal: activeSignal() }))
      .rejects.toThrow("HTTP 404: image not found");
  });

  it("returns the specified 403 hotlink-protection error", async () => {
    const { url } = await startServer((_request, response) => {
      response.writeHead(403);
      response.end();
    });

    await expect(createDownloaderForTests()(url, { signal: activeSignal() }))
      .rejects.toThrow("HTTP 403: the server blocked the request (hotlink protection?)");
  });

  it("retries 500 responses twice before returning the HTTP error", async () => {
    let requestCount = 0;
    const { url } = await startServer((_request, response) => {
      requestCount += 1;
      response.writeHead(500);
      response.end();
    });

    await expect(createDownloaderForTests()(url, { signal: activeSignal() }))
      .rejects.toThrow("HTTP 500: request failed");
    expect(requestCount).toBe(3);
  });

  it("retries 429 with Retry-After and succeeds", async () => {
    let requestCount = 0;
    const image = await sharp({
      create: {
        width: 2,
        height: 2,
        channels: 3,
        background: "#aa8833"
      }
    }).png().toBuffer();
    const { url } = await startServer((_request, response) => {
      requestCount += 1;
      if (requestCount === 1) {
        response.writeHead(429, { "retry-after": "0" });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "image/png" });
      response.end(image);
    });

    await expect(createDownloaderForTests()(url, { signal: activeSignal() }))
      .resolves.toEqual(image);
    expect(requestCount).toBe(2);
  });

  it("times out a server that does not respond", async () => {
    const { url } = await startServer(() => undefined);

    await expect(createDownloaderForTests(50)(url, { signal: activeSignal() }))
      .rejects.toThrow("Timed out after 0.05s");
  });

  it("rejects HTML responses with the direct-link guidance", async () => {
    const { url } = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<!doctype html><html><body>not an image</body></html>");
    });

    await expect(createDownloaderForTests()(url, { signal: activeSignal() }))
      .rejects.toThrow(
        "This URL returned a web page, not an image. Use the direct image link."
      );
  });

  it("aborts a streamed response as soon as it exceeds 50 MB", async () => {
    const { url } = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(Buffer.alloc(50 * 1024 * 1024 + 1));
    });

    await expect(createDownloaderForTests(5_000)(url, { signal: activeSignal() }))
      .rejects.toThrow("File too large (limit 50 MB)");
  });

  it("blocks a redirect to a private IP before requesting it", async () => {
    let requestCount = 0;
    const { url } = await startServer((request, response) => {
      requestCount += 1;
      if (request.url === "/redirect") {
        response.writeHead(302, {
          location: "http://127.0.0.1:1/image"
        });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "image/png" });
      response.end();
    });

    await expect(
      createDownloaderForTests()(`${url}/redirect`, { signal: activeSignal() })
    ).rejects.toThrow("Blocked: URL points to a private network address");
    expect(requestCount).toBe(1);
  });

  it("blocks DNS results that resolve a public-looking hostname to a private address", async () => {
    const downloader = createDownloaderForTests(2_000, {
      lookupAll: async () => [{ address: "10.1.2.3", family: 4 }]
    });

    await expect(downloader("https://images.example.test/photo", {
      signal: activeSignal()
    })).rejects.toThrow("Blocked: URL points to a private network address");
  });

  it.each([
    "http://127.0.0.1/image",
    "http://[::1]/image",
    "http://[fc00::1]/image",
    "http://[::ffff:10.0.0.1]/image"
  ])("blocks a URL with private IP address %s before connecting", async (url) => {
    await expect(createDownloaderForTests()(url, {
      signal: activeSignal()
    })).rejects.toThrow("Blocked: URL points to a private network address");
  });

  it("returns a clear error for DNS resolution failure", async () => {
    const downloader = createDownloaderForTests(2_000, {
      lookupAll: async () => {
        throw new Error("DNS lookup failed");
      }
    });

    await expect(downloader("https://missing.example.test/photo", {
      signal: activeSignal()
    })).rejects.toThrow("Unable to resolve image host");
  });

  it("follows a public redirect and rejects redirect loops after the limit", async () => {
    const image = await sharp({
      create: {
        width: 2,
        height: 2,
        channels: 3,
        background: "#3388aa"
      }
    }).png().toBuffer();
    const { url } = await startServer((request, response) => {
      if (request.url === "/start") {
        response.writeHead(302, { location: "/middle" });
        response.end();
        return;
      }
      if (request.url === "/middle") {
        response.writeHead(302, { location: "/image" });
        response.end();
        return;
      }
      if (request.url === "/loop") {
        response.writeHead(302, { location: "/loop" });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "image/png" });
      response.end(image);
    });
    const downloader = createDownloaderForTests();

    await expect(downloader(`${url}/start`, { signal: activeSignal() }))
      .resolves.toEqual(image);
    await expect(downloader(`${url}/loop`, { signal: activeSignal() }))
      .rejects.toThrow("Too many redirects");
  });

  it("retries a dropped connection and fails after three attempts", async () => {
    let requestCount = 0;
    const { url } = await startServer((request) => {
      requestCount += 1;
      request.socket.destroy();
    });

    await expect(createDownloaderForTests()(url, { signal: activeSignal() }))
      .rejects.toThrow();
    expect(requestCount).toBe(3);
  });

  it("retries a response that is interrupted before its declared body completes", async () => {
    let requestCount = 0;
    const { url } = await startServer((_request, response) => {
      requestCount += 1;
      response.writeHead(200, {
        "content-length": "128",
        "content-type": "image/png"
      });
      response.write(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      response.destroy();
    });

    await expect(createDownloaderForTests()(url, { signal: activeSignal() }))
      .rejects.toThrow();
    expect(requestCount).toBe(3);
  });
});
