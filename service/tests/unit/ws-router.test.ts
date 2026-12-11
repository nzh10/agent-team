import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetchRemoteImages, type RemoteImage } from "../../src/server/ws-router";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { testDirectory } from "./helpers/temp-directory";

const LIMIT = 50 * 1024 * 1024;
const image = (dir: string, name: string): RemoteImage => ({
  name,
  url: `/uploads/${name}`,
  path: path.join(dir, name),
});

describe("fetchRemoteImages", () => {
  let server: http.Server;
  let origin: string;
  let unreachable: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/redirect.png") return res.writeHead(302, { location: "/image.png" }).end();
      if (req.url === "/image.png") return res.end("image bytes");
      if (req.url === "/declared.png")
        return res.writeHead(200, { "content-length": LIMIT + 1 }).end();
      if (req.url === "/streamed.png") {
        res.writeHead(200);
        res.write(Buffer.alloc(LIMIT + 1));
        return res.end();
      }
      return res.writeHead(404).end();
    });
    origin = `http://127.0.0.1:${await listenOnLoopback(server)}`;
    const closed = net.createServer();
    unreachable = `http://127.0.0.1:${await listenOnLoopback(closed)}`;
    await closeLoopback(closed);
  });

  afterAll(() => {
    server.closeAllConnections();
    return closeLoopback(server);
  });

  it("follows redirects and writes only the final private image", async () => {
    const dir = testDirectory("yaat-remote-image-");
    const target = image(dir, "redirect.png");
    await fetchRemoteImages(origin, [target]);
    expect(fs.readFileSync(target.path, "utf8")).toBe("image bytes");
    expect(fs.readdirSync(dir)).toEqual(["redirect.png"]);
    if (process.platform !== "win32") expect(fs.statSync(target.path).mode & 0o777).toBe(0o600);
  });

  it("contains HTTP, size, and network failures without leaving files", async () => {
    for (const name of ["missing.png", "declared.png", "streamed.png", "unreachable.png"]) {
      const dir = testDirectory("yaat-remote-image-");
      const base = name === "unreachable.png" ? unreachable : origin;
      await expect(fetchRemoteImages(base, [image(dir, name)])).resolves.toBeUndefined();
      expect(fs.readdirSync(dir)).toEqual([]);
    }
  });
});
