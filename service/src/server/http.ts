import * as crypto from "crypto";
import { detectImageExt } from "../storage/image";
import { json, readJson } from "./response";
import { yaatLayout, ensurePrivateDir, PRIVATE_FILE_MODE } from "../storage/layout";
import * as fs from "fs";
import * as os from "os";
import type * as http from "http";
import * as path from "path";
import { pipeline } from "stream";
import * as zlib from "zlib";
import {
  ContextNotFoundError,
  parseContextItemRequest,
  parseContextRequest,
} from "../usage/context-request";
import { sessionContextItemView, sessionContextView } from "../usage/context-service";
import { parseUsageRequest, type UsageRequest } from "../usage/request";
import { usageView } from "../usage/service";
import { PushStore, SubscriptionLimit } from "../push/store";
import { InvalidSubscription } from "../push/transport";
import type { Auth } from "./auth";
import { formatReport, type RuntimeReport } from "./diagnostics";
import { NotRegularFile, readFileView, resolveFilePath } from "../repo/files";
import { changes, fileDiff, NotARepository } from "../repo/diff";
import { openInVSCode, VSCodeUnavailable } from "../repo/vscode";
import { boardRef, findBySuffix, resolveProjectPath } from "../project/paths";
import { telemetryBatchSchema, type TelemetryStore } from "../storage/telemetry";

// Where a project's board paths lead: its repository and its notes.
export interface ProjectPaths {
  root: string | null;
  notesDir: string;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
  ".bmp": "image/bmp",
};

type Disposition = "inline" | "attachment";

function contentDisposition(disposition: Disposition, filename: string): string {
  const fallback = filename.replace(/[^ -~]|["\\/%;]/g, "_");
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

const GZIP_EXTS = new Set([".js", ".css", ".html", ".json", ".svg", ".webmanifest", ".wasm"]);

// Everything that is not the WebSocket: login, the app bundle, uploads,
// file previews and layout debug snapshots.
export class HttpHandler {
  // Pre-compressed static assets (the JS bundle is ~600 KB raw; gzip is
  // roughly a quarter of that). Cached by path + mtime.
  private gzipCache = new Map<string, { mtimeMs: number; data: Buffer; buildId?: string }>();
  private cachedBuildId: { mtimeMs: number; id: string } | null = null;

  constructor(
    private auth: Auth,
    private webDir: string,
    private uploadsDir: string,
    private baseDir: string,
    // A workspace's folder, for file paths relative to it.
    private cwdOf: (workspaceId: string) => string | undefined = () => undefined,
    // The base branch of the workspace's pull request, if it has one.
    private prBaseOf: (workspaceId: string) => string | null | undefined = () => undefined,
    private projectOf: (projectId: string) => ProjectPaths | undefined = () => undefined,
    private openFile: (file: string, line: number | undefined) => Promise<void> = openInVSCode,
    // The notes of the project a workspace belongs to.
    private notesOf: (workspaceId: string) => string | undefined = () => undefined,
    private diagnostics?: () => RuntimeReport,
    private telemetry?: TelemetryStore,
    private push = new PushStore(baseDir),
    private contextWindowsOf: (workspaceId: string) => Record<string, number> | undefined = () =>
      undefined,
  ) {}

  handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      // Normalised before the auth check: "/icons/..%2findex.html" must not
      // count as a public icon.
      const pathname = path.posix.normalize(decodeURIComponent(url.pathname));

      if (this.auth.enabled) {
        if (pathname === "/login") return this.auth.handleLogin(req, res);
        // Install metadata must be fetchable without a session: iOS reads the
        // manifest and icons when adding to the home screen.
        const publicAsset =
          pathname === "/sw.js" ||
          pathname === "/manifest.webmanifest" ||
          pathname.startsWith("/icons/");
        if (!publicAsset && !this.auth.isAuthenticated(req)) {
          if (
            pathname === "/api" ||
            pathname.startsWith("/api/") ||
            (req.method === "POST" && (pathname === "/upload" || pathname === "/debug/snapshot"))
          ) {
            return json(res, 401, { error: "Authentication required" });
          }
          // Resolve from the browser's encoded path, below any proxy mount prefix.
          const depth = url.pathname.slice(1).split("/").length - 1;
          res.statusCode = 302;
          const ws = (pathname === "/" || pathname === "/index.html") && url.searchParams.get("ws");
          res.setHeader(
            "Location",
            `${"../".repeat(depth)}login${ws ? `?ws=${encodeURIComponent(ws)}` : ""}`,
          );
          res.end();
          return;
        }
      }

      if (pathname.startsWith("/api/push/")) {
        return void this.handlePush(req, res, pathname.slice("/api/push/".length)).catch(
          (err: unknown) => {
            if (err instanceof SubscriptionLimit)
              return json(res, 409, { error: "Subscription limit reached" });
            if (err instanceof InvalidSubscription)
              return json(res, 400, { error: "Invalid push subscription" });
            json(res, 503, { error: "Push service unavailable" });
          },
        );
      }
      if (req.method === "POST" && pathname === "/api/telemetry" && this.telemetry)
        return receiveTelemetry(req, res, this.telemetry);
      if (req.method === "GET" && pathname === "/api/telemetry/summary" && this.telemetry) {
        const raw = url.searchParams.get("days") ?? "30";
        const days = Number(raw);
        if (!/^\d{1,3}$/.test(raw) || days < 1 || days > 365)
          return json(res, 400, { error: "days must be an integer from 1 to 365" });
        return json(res, 200, this.telemetry.summary(days));
      }

      if (req.method === "GET" && pathname === "/api/usage/overview") {
        let request: UsageRequest;
        try {
          request = parseUsageRequest(url.searchParams);
        } catch {
          return json(res, 400, { error: "Invalid usage filters" });
        }
        return void usageView(this.baseDir, request).then(
          (view) => json(res, 200, view),
          (error: unknown) =>
            error instanceof RangeError
              ? json(res, 400, { error: "Invalid usage query" })
              : json(res, 503, { error: "Usage data unavailable" }),
        );
      }

      const contextRoute = /^\/api\/workspaces\/([^/]+)\/context(?:\/(item))?$/.exec(pathname);
      if (req.method === "GET" && contextRoute) {
        const workspaceId = contextRoute[1];
        if (this.cwdOf(workspaceId) === undefined)
          return json(res, 404, { error: "No such workspace" });
        if (contextRoute[2] === "item") {
          try {
            const query = parseContextItemRequest(workspaceId, url.searchParams);
            return void sessionContextItemView(this.baseDir, query).then(
              (body) => (body ? json(res, 200, body) : json(res, 404, { error: "No such item" })),
              (error: unknown) =>
                error instanceof RangeError
                  ? error.message === "Step out of range"
                    ? json(res, 400, { error: "Step out of range", code: "step_out_of_range" })
                    : json(res, 400, { error: "Invalid context item query" })
                  : error instanceof ContextNotFoundError
                    ? json(res, 404, { error: error.message })
                    : json(res, 503, { error: "Session context unavailable" }),
            );
          } catch {
            return json(res, 400, { error: "Invalid context item query" });
          }
        }
        try {
          const query = parseContextRequest(workspaceId, url.searchParams);
          return void sessionContextView(
            this.baseDir,
            query,
            this.contextWindowsOf(workspaceId),
          ).then(
            (view) => json(res, 200, view),
            (error: unknown) =>
              error instanceof RangeError
                ? error.message === "Step out of range"
                  ? json(res, 400, { error: "Step out of range", code: "step_out_of_range" })
                  : json(res, 400, { error: "Invalid context query" })
                : error instanceof ContextNotFoundError
                  ? json(res, 404, { error: error.message })
                  : json(res, 503, { error: "Session context unavailable" }),
          );
        } catch {
          return json(res, 400, { error: "Invalid context query" });
        }
      }

      if (req.method === "GET" && pathname === "/api/diagnostics" && this.diagnostics) {
        const report = this.diagnostics();
        if (url.searchParams.get("format") === "text") {
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          res.end(formatReport(report));
        } else json(res, 200, report);
        return;
      }

      if (req.method === "POST" && pathname === "/debug/snapshot")
        return this.handleSnapshot(req, res);

      if (req.method === "GET" && (pathname === "/api/file" || pathname === "/api/file/raw"))
        return this.handleFile(url, pathname === "/api/file/raw", res);

      if (req.method === "POST" && pathname === "/api/open") return this.handleOpen(req, res);

      if (req.method === "GET" && (pathname === "/api/diff" || pathname === "/api/diff/file"))
        return this.handleDiff(url, pathname === "/api/diff/file", res);

      if (req.method === "POST" && pathname === "/upload") return this.handleUpload(req, res);

      const rawPath = (req.url ?? "/").replace(/^https?:\/\/[^/?#]*/i, "").split(/[?#]/, 1)[0];
      const requestPath = decodeURIComponent(rawPath);
      if (requestPath.startsWith("/avatars/") || pathname.startsWith("/avatars/")) {
        const name = requestPath.slice("/avatars/".length);
        if (
          requestPath !== `/avatars/${name}` ||
          !name ||
          /[/\\\\\0]/.test(name) ||
          name === "." ||
          name === ".."
        )
          return notFound(res);
        return this.serveAvatar(name, res);
      }

      const upload = pathname.startsWith("/uploads/");
      const root = upload ? this.uploadsDir : this.webDir;
      const filePath = upload
        ? pathname.slice("/uploads/".length)
        : pathname === "/"
          ? "/index.html"
          : pathname;
      const target = path.normalize(path.join(root, filePath));
      if (!target.startsWith(root + path.sep) && target !== root) {
        res.statusCode = 403;
        res.end("Forbidden");
        return;
      }
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return notFound(res);
      const extension = path.extname(target);
      const ext = upload ? extension.toLowerCase() : extension;
      res.setHeader("Content-Type", MIME[ext] ?? "application/octet-stream");
      const isIndexHtml = !upload && (pathname === "/" || pathname === "/index.html");
      if (upload) {
        if (url.searchParams.get("download") === "1") {
          const name = path.win32
            .basename(url.searchParams.get("name") ?? "")
            .replace(/[\p{Cc}\p{Bidi_Control}]/gu, "")
            .trimEnd()
            .replace(/^[.\s]+/, "");
          res.setHeader(
            "Content-Disposition",
            contentDisposition("attachment", name || path.basename(target)),
          );
          res.setHeader("Cache-Control", "no-store");
        } else res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        // Uploaded .html/.svg would otherwise run script on the app's origin.
        res.setHeader("Content-Security-Policy", "sandbox");
        res.setHeader("X-Content-Type-Options", "nosniff");
      } else if (pathname === "/sw.js") {
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Service-Worker-Allowed", "./");
      } else if (isIndexHtml || pathname === "/manifest.webmanifest") {
        res.setHeader("Cache-Control", "no-cache");
      } else if (pathname.startsWith("/assets/")) {
        // Everything under assets/ is content-hashed by Vite (JS, CSS, fonts).
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      } else if (pathname.startsWith("/icons/") || pathname.startsWith("/file-icons/")) {
        // Not content-hashed, so not immutable; a day spares the home-screen
        // app a re-download on every cold start.
        res.setHeader("Cache-Control", "public, max-age=86400");
      }
      if (isIndexHtml) {
        this.serveIndexHtml(target, req.headers["accept-encoding"], res);
        return;
      }
      const gz = !upload && this.gzipped(target, ext, req.headers["accept-encoding"]);
      if (gz) {
        res.setHeader("Content-Encoding", "gzip");
        res.setHeader("Vary", "Accept-Encoding");
        res.end(gz);
        return;
      }
      pipeline(fs.createReadStream(target), res, () => {});
    } catch (e) {
      res.statusCode = 500;
      res.end(String(e));
    }
  }

  private async handlePush(req: http.IncomingMessage, res: http.ServerResponse, action: string) {
    if (req.method === "GET" && action === "public-key")
      return json(res, 200, { publicKey: this.push.publicKey() });
    if (req.method !== "POST" || !["subscribe", "unsubscribe", "test"].includes(action))
      return json(res, 404, { error: "No such push action" });
    if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
      return json(res, 415, { error: "Send JSON" });
    const payload = await readJson(req, res, 8192);
    if (!payload) return;
    const body = payload.value;
    if (action === "test")
      return json(
        res,
        200,
        await this.push.broadcast({ trigger: "test", test: true, body: "Test notification" }),
      );
    if (action === "subscribe") await this.push.subscribe(body);
    else this.push.unsubscribe((body as { endpoint?: unknown } | null)?.endpoint);
    json(res, 200, { ok: true });
  }

  private serveAvatar(name: string, res: http.ServerResponse): void {
    const platform = process.platform;
    for (const base of [this.baseDir, this.webDir]) {
      let realBase: string;
      try {
        realBase = fs.realpathSync(base);
      } catch (e) {
        if (["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) continue;
        throw e;
      }
      const file = path.join(realBase, "avatars", name);
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
      let fd: number;
      try {
        // Darwin's O_NOFOLLOW_ANY rejects symlinks in parent components too.
        const flags =
          platform === "darwin"
            ? fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | 0x20000000
            : platform === "win32"
              ? fs.constants.O_RDONLY
              : fs.constants.O_RDONLY |
                (fs.constants.O_NONBLOCK ?? 0) |
                (fs.constants.O_NOFOLLOW ?? 0);
        fd = fs.openSync(file, flags);
      } catch (e) {
        if (
          ["ENOENT", "ENOTDIR", "ELOOP", "ENXIO", "EMLINK"].includes(
            (e as NodeJS.ErrnoException).code ?? "",
          )
        )
          continue;
        throw e;
      }
      let confined = false;
      try {
        confined = isConfinedAvatar(fd, file, platform);
      } catch (e) {
        fs.closeSync(fd);
        throw e;
      }
      if (!confined) {
        fs.closeSync(fd);
        continue;
      }
      res.setHeader(
        "Content-Type",
        MIME[path.extname(name).toLowerCase()] ?? "application/octet-stream",
      );
      res.setHeader("Cache-Control", "private, no-cache");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "sandbox");
      pipeline(fs.createReadStream(file, { fd }), res, () => {});
      return;
    }
    notFound(res);
  }

  // Identifies the served bundle; a client that reconnects and sees a
  // different id reloads itself (home-screen apps never reload on their own).
  buildId(): string {
    const indexPath = path.join(this.webDir, "index.html");
    try {
      const mtimeMs = fs.statSync(indexPath).mtimeMs;
      if (this.cachedBuildId && this.cachedBuildId.mtimeMs === mtimeMs) {
        return this.cachedBuildId.id;
      }
      const html = fs.readFileSync(indexPath, "utf-8");
      const id = crypto.createHash("sha1").update(html).digest("hex").slice(0, 12);
      this.cachedBuildId = { mtimeMs, id };
      return id;
    } catch {
      return String(process.pid);
    }
  }

  // File preview: a view (listing, text, or what kind of file it is) as JSON,
  // or the raw bytes for images and downloads. Relative paths are resolved
  // against the workspace directory.
  // With a project instead of a workspace, the path is one its board wrote,
  // and only its notes and repository are read.
  private handleFile(url: URL, raw: boolean, res: http.ServerResponse): void {
    const input = url.searchParams.get("path") ?? "";
    const disposition = raw
      ? url.searchParams.get("download") === "1"
        ? "attachment"
        : "inline"
      : null;
    const literalPath = url.searchParams.get("literal") === "1";
    const project = url.searchParams.get("project");
    if (project === null) {
      const found = this.workspacePath(url.searchParams.get("ws") ?? "", input, literalPath);
      return this.sendFile(found.abs, disposition, res, undefined, found.ref);
    }
    this.projectPath(project, input).then(
      (found) =>
        "status" in found
          ? json(res, found.status, { error: found.error })
          : this.sendFile(found.abs, disposition, res, found.candidates, found.ref),
      (e: unknown) => json(res, 500, { error: errorMessage(e) }),
    );
  }

  // Sessions of a project write notes/... for its notes, as its board does;
  // a file at that path in the workspace's own folder comes first. A note
  // comes with `ref`, its notes/... path, for the notes/... links in it.
  private workspacePath(
    ws: string,
    input: string,
    literalPath = false,
  ): { abs: string; ref?: string } {
    const own = resolveFilePath(
      this.cwdOf(ws) ?? os.homedir(),
      input || ".",
      process.platform,
      literalPath,
    );
    if (literalPath) return { abs: own };
    const notes = this.notesOf(ws);
    if (!notes) return { abs: own };
    const p = input.trim();
    const abs =
      /^notes([\\/]|$)/.test(p) && !fs.existsSync(own)
        ? path.resolve(notes, p.slice("notes".length).replace(/^[\\/]+/, "") || ".")
        : own;
    const rel = path.relative(notes, abs);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return { abs };
    const normRel = rel.replace(/\\/g, "/");
    return { abs, ref: normRel ? `notes/${normRel}` : "notes" };
  }

  // For a project's board: `ref`, the path as it writes it (the one found
  // for a shorthand), and `candidates`, what a path not there may mean.
  private sendFile(
    abs: string,
    disposition: Disposition | null,
    res: http.ServerResponse,
    candidates?: string[],
    ref?: string,
  ): void {
    const fail = (e: unknown) => {
      const code = (e as NodeJS.ErrnoException).code;
      const [status, error] =
        e instanceof NotRegularFile
          ? [400, e.message]
          : code === "ENOENT" || code === "ENOTDIR"
            ? [404, "No such file or directory"]
            : code === "ENAMETOOLONG" || code === "ELOOP"
              ? [400, "Not a path that can be opened"]
              : code === "EACCES" || code === "EPERM"
                ? [403, "Permission denied"]
                : [500, errorMessage(e)];
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(
        JSON.stringify({ error, path: abs, ...(status === 404 && candidates && { candidates }) }),
      );
    };
    if (disposition) return this.sendRaw(abs, disposition, res, fail);
    readFileView(abs).then((view) => {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify(ref === undefined ? view : { ...view, ref }));
    }, fail);
  }

  private async projectPath(
    projectId: string,
    input: string,
  ): Promise<
    { abs: string; ref: string; candidates?: string[] } | { status: number; error: string }
  > {
    const paths = this.projectOf(projectId);
    if (!paths) return { status: 404, error: "No such project" };
    if (input.length > 4096) return { status: 400, error: "Not a path that can be opened" };
    const abs = resolveProjectPath(input || ".", paths.root, paths.notesDir);
    if (!abs) return { status: 403, error: "Outside the project's repository and notes" };
    const ref = (p: string) => boardRef(p, paths.root, paths.notesDir);
    if (fs.existsSync(abs)) return { abs, ref: ref(abs) };
    const found = await findBySuffix(input, paths.root, paths.notesDir);
    if (found.length === 1) return { abs: found[0].abs, ref: found[0].ref };
    return {
      abs,
      ref: ref(abs),
      ...(found.length > 0 && { candidates: found.slice(0, 20).map((f) => f.ref) }),
    };
  }

  // A file of a project's board opened in the user's VS Code. JSON only, so
  // another site's form cannot post it.
  private handleOpen(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) {
      return json(res, 415, { error: "Send JSON" });
    }
    const limit = 64 * 1024;
    const collected = collectBody(req, limit);
    req.on("end", () => {
      if (collected.size > limit) return json(res, 413, { error: "Too large" });
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(collected.chunks).toString());
      } catch {
        return json(res, 400, { error: "Not JSON" });
      }
      const { project, path: input, line } = (body ?? {}) as Record<string, unknown>;
      if (typeof project !== "string" || typeof input !== "string") {
        return json(res, 400, { error: "Give the project and the path" });
      }
      this.open(project, input, typeof line === "number" && line > 0 ? line : undefined).then(
        ([status, reply]) => json(res, status, reply),
        (e: unknown) => json(res, 500, { error: errorMessage(e) }),
      );
    });
  }

  // Only an existing file: VS Code opens a folder as a new window, and a
  // missing file as an empty editor that saving would create.
  private async open(project: string, input: string, line: number | undefined) {
    const found = await this.projectPath(project, input);
    if ("status" in found) return [found.status, { error: found.error }] as const;
    const stat = await fs.promises.stat(found.abs).catch(() => null);
    if (!stat) return [404, { error: "No such file or directory" }] as const;
    if (!stat.isFile()) return [400, { error: "Not a file" }] as const;
    try {
      await this.openFile(found.abs, line);
      return [200, { opened: found.abs }] as const;
    } catch (e) {
      const error = errorMessage(e);
      return [e instanceof VSCodeUnavailable ? 503 : 500, { error }] as const;
    }
  }

  // The changes of the repository holding `dir` (the workspace's folder by
  // default) against its base branch, or one file's diff.
  private handleDiff(url: URL, one: boolean, res: http.ServerResponse): void {
    const ws = url.searchParams.get("ws") ?? "";
    const cwd = this.cwdOf(ws) ?? os.homedir();
    const dir = resolveFilePath(cwd, url.searchParams.get("dir") || ".");
    const q = (k: string) => url.searchParams.get(k) ?? "";
    const work = one
      ? fileDiff(
          dir,
          {
            path: q("path"),
            ...(q("old") && { oldPath: q("old") }),
            untracked: q("untracked") === "1",
          },
          q("against"),
        )
      : changes(dir, dir === cwd ? this.prBaseOf(ws) : null);
    work.then(
      (body) => json(res, 200, body),
      (e: unknown) =>
        json(res, e instanceof NotARepository ? 404 : 400, {
          error: errorMessage(e),
        }),
    );
  }

  // Headers go out only once the file is open, so an unreadable file is
  // still an error response; a cancelled download closes the file.
  private sendRaw(
    abs: string,
    disposition: Disposition,
    res: http.ServerResponse,
    fail: (e: unknown) => void,
  ): void {
    fs.promises.stat(abs).then((stat) => {
      if (!stat.isFile()) return fail(new NotRegularFile());
      const stream = fs.createReadStream(abs);
      stream.once("error", (e) => {
        if (!res.headersSent) fail(e);
      });
      stream.once("open", () => {
        const ext = path.extname(abs).trim().toLowerCase();
        res.setHeader("Content-Type", MIME[ext] ?? "application/octet-stream");
        // A previewed .html/.svg must not run script on the app's origin; a
        // sandboxed PDF would not render at all.
        if (ext !== ".pdf") res.setHeader("Content-Security-Policy", "sandbox");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Content-Disposition", contentDisposition(disposition, path.basename(abs)));
        pipeline(stream, res, () => {});
      });
    }, fail);
  }

  private handleUpload(req: http.IncomingMessage, res: http.ServerResponse): void {
    const limit = 50 * 1024 * 1024;
    const body = collectBody(
      req,
      limit,
      () => rejectOversize(req, res),
      (size) => size > limit,
    );
    req.on("end", () => {
      if (body.size > limit) return;
      const buffer = Buffer.concat(body.chunks);
      const rawName = decodeUploadFilename(req.headers["x-filename"]);
      const contentType = (req.headers["content-type"] ?? "").split(";", 1)[0].trim().toLowerCase();
      // Browser compression re-encodes PNG/WebP to JPEG while keeping the original filename
      // in X-Filename; Pi validates attachment magic bytes against the stored file extension.
      const rawExt = path.extname(rawName).toLowerCase();
      const ext =
        detectImageExt(buffer) ??
        UPLOAD_MIME_EXT.get(contentType) ??
        (ALLOWED_UPLOAD_EXTS.has(rawExt) ? rawExt : ".jpg");
      const filename = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`;
      const filePath = path.join(this.uploadsDir, filename);
      try {
        fs.writeFileSync(filePath, buffer, { flag: "wx", mode: PRIVATE_FILE_MODE });
      } catch (err) {
        console.error(`[upload] failed to save ${filename}:`, err);
        res.statusCode = 500;
        return uploadJson(res, { error: "Failed to save upload" });
      }
      console.log(`[upload] saved ${rawName} → ${filename} (${buffer.length} bytes)`);
      uploadJson(res, { url: `uploads/${filename}`, name: rawName });
    });
  }

  // Layout debug snapshots from the webview (see debugSnapshot.ts) land in
  // logs/debug/ so they can be inspected with the repo tools.
  private handleSnapshot(req: http.IncomingMessage, res: http.ServerResponse): void {
    const body = collectBody(req, 8 * 1024 * 1024, () => rejectOversize(req, res));
    req.on("end", () => {
      const { debugDir: dir, root } = yaatLayout(this.baseDir);
      ensurePrivateDir(dir, root);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const file = path.join(dir, `snapshot-${stamp}.json`);
      fs.writeFileSync(file, Buffer.concat(body.chunks), { flag: "wx", mode: PRIVATE_FILE_MODE });
      const rel = path.relative(this.baseDir, file);
      console.log(`[debug] snapshot saved ${rel} (${body.size} bytes)`);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ path: rel }));
    });
  }

  private serveIndexHtml(
    target: string,
    acceptEncoding: string | string[] | undefined,
    res: http.ServerResponse,
  ): void {
    const buildId = this.buildId();
    res.setHeader("Vary", "Accept-Encoding");
    if (acceptsGzip(acceptEncoding)) {
      const mtimeMs = fs.statSync(target).mtimeMs;
      const cached = this.gzipCache.get(target);
      if (cached && cached.mtimeMs === mtimeMs && cached.buildId === buildId) {
        res.setHeader("Content-Encoding", "gzip");
        res.setHeader("Content-Length", cached.data.length);
        res.end(cached.data);
        return;
      }
      const body = Buffer.from(injectBuildId(fs.readFileSync(target, "utf-8"), buildId), "utf-8");
      const gz = zlib.gzipSync(body, { level: 6 });
      this.gzipCache.set(target, { mtimeMs, data: gz, buildId });
      res.setHeader("Content-Encoding", "gzip");
      res.setHeader("Content-Length", gz.length);
      res.end(gz);
      return;
    }
    const body = Buffer.from(injectBuildId(fs.readFileSync(target, "utf-8"), buildId), "utf-8");
    res.setHeader("Content-Length", body.length);
    res.end(body);
  }

  private gzipped(
    file: string,
    ext: string,
    acceptEncoding: string | string[] | undefined,
  ): Buffer | null {
    if (!GZIP_EXTS.has(ext) || !acceptsGzip(acceptEncoding)) return null;
    const mtimeMs = fs.statSync(file).mtimeMs;
    const cached = this.gzipCache.get(file);
    if (cached && cached.mtimeMs === mtimeMs) return cached.data;
    const data = zlib.gzipSync(fs.readFileSync(file), { level: 6 });
    this.gzipCache.set(file, { mtimeMs, data });
    return data;
  }
}

function acceptsGzip(acceptEncoding: string | string[] | undefined): boolean {
  const accept = Array.isArray(acceptEncoding) ? acceptEncoding.join(",") : (acceptEncoding ?? "");
  return /\bgzip\b/.test(accept);
}

function injectBuildId(html: string, buildId: string): string {
  const tag = `<meta name="yaat-build" content="${buildId}" />`;
  if (/<head(?:\s[^>]*)?>/i.test(html)) {
    return html.replace(/<head(?:\s[^>]*)?>/i, (match) => `${match}\n    ${tag}`);
  }
  if (/<html(?:\s[^>]*)?>/i.test(html)) {
    return html.replace(/<html(?:\s[^>]*)?>/i, (match) => `${match}<head>${tag}</head>`);
  }
  return `${tag}${html}`;
}

function collectBody(
  req: http.IncomingMessage,
  limit: number,
  onOverflow?: (chunks: Buffer[]) => void,
  stopped?: (size: number) => boolean,
) {
  const body = { chunks: [] as Buffer[], size: 0 };
  req.on("data", (chunk: Buffer) => {
    if (stopped?.(body.size)) return;
    body.size += chunk.length;
    if (body.size > limit) onOverflow?.(body.chunks);
    else body.chunks.push(chunk);
  });
  return body;
}

function rejectOversize(req: http.IncomingMessage, res: http.ServerResponse): void {
  res.statusCode = 413;
  res.end();
  req.destroy();
}

function notFound(res: http.ServerResponse): void {
  res.statusCode = 404;
  res.end("Not found");
}

function uploadJson(res: http.ServerResponse, body: unknown): void {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.end(JSON.stringify(body));
}

const TELEMETRY_BODY_MAX = 8 * 1024;

function sameOriginTelemetry(req: http.IncomingMessage): boolean {
  const { origin, host, "sec-fetch-site": site } = req.headers;
  if (!origin || (site !== undefined && site !== "same-origin")) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.origin !== origin || !["http:", "https:"].includes(parsed.protocol)) return false;
    // Browser-controlled Fetch Metadata also works behind a TLS-terminating
    // proxy that rewrites Host. Without it, accept only the direct HTTP origin.
    return site === "same-origin" || (!!host && origin === new URL(`http://${host}`).origin);
  } catch {
    return false;
  }
}

function receiveTelemetry(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  store: TelemetryStore,
): void {
  const noContent = () => {
    res.statusCode = 204;
    res.end();
  };
  const reject = (status: number, error: string) => {
    req.resume();
    json(res, status, { error });
  };
  if (!store.enabled) {
    req.resume();
    return noContent();
  }
  if (!sameOriginTelemetry(req)) return reject(403, "Expected a same-origin request");
  if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
    return reject(415, "Send JSON");
  if (Number(req.headers["content-length"]) > TELEMETRY_BODY_MAX) return reject(413, "Too large");

  const collected = collectBody(
    req,
    TELEMETRY_BODY_MAX,
    (chunks) => {
      chunks.length = 0;
      reject(413, "Too large");
    },
    () => res.writableEnded,
  );
  req.on("error", () => {
    if (!res.writableEnded) res.destroy();
  });
  req.on("end", () => {
    if (res.writableEnded) return;
    if (!store.enabled) return noContent();
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(collected.chunks).toString("utf8"));
    } catch {
      return json(res, 400, { error: "Invalid telemetry JSON" });
    }
    const batch = telemetryBatchSchema.safeParse(body);
    if (!batch.success) return json(res, 400, { error: "Invalid telemetry batch" });
    try {
      store.append(batch.data);
      noContent();
    } catch {
      json(res, 500, { error: "Could not store telemetry" });
    }
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isConfinedAvatar(fd: number, file: string, platform: NodeJS.Platform): boolean {
  const fdStat = fs.fstatSync(fd, { bigint: true });
  if (!fdStat.isFile()) return false;
  if (platform === "darwin") return true;
  if (platform === "linux") return fs.readlinkSync(`/proc/self/fd/${fd}`) === file;
  let realFile: string;
  try {
    realFile = fs.realpathSync(file);
  } catch (e) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes((e as NodeJS.ErrnoException).code ?? "")) {
      return false;
    }
    throw e;
  }
  const samePath =
    platform === "win32" ? realFile.toLowerCase() === file.toLowerCase() : realFile === file;
  if (!samePath) return false;
  const pathStat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return Boolean(pathStat?.isFile() && pathStat.dev === fdStat.dev && pathStat.ino === fdStat.ino);
}

const UPLOAD_MIME_EXT = new Map([
  ["image/jpeg", ".jpg"],
  ["image/jpg", ".jpg"],
  ["image/png", ".png"],
  ["image/gif", ".gif"],
  ["image/webp", ".webp"],
]);

const ALLOWED_UPLOAD_EXTS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);

function decodeUploadFilename(header: string | string[] | undefined): string {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return "image.jpg";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}
