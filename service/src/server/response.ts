import type { IncomingMessage, ServerResponse } from "node:http";

export type BodyOverflowPolicy = "destroy" | "drain";

/** Read at most limit bytes, applying the route's connection and response overflow policy. */
export function readBody(
  req: IncomingMessage,
  res: ServerResponse,
  limit: number,
  policy: BodyOverflowPolicy,
): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (body?: Buffer) => {
      if (settled) return;
      settled = true;
      resolve(body);
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size <= limit) {
        chunks.push(chunk);
        return;
      }
      chunks.length = 0;
      if (policy === "drain") {
        finish();
        req.resume();
        if (!res.writableEnded) json(res, 413, { error: "Too large" });
      } else {
        res.statusCode = 413;
        res.end();
        finish();
        req.destroy();
      }
    });
    req.once("end", () => {
      if (!settled) finish(Buffer.concat(chunks));
    });
    req.once("error", () => {
      if (!res.writableEnded) res.destroy();
      finish();
    });
  });
}

/** Enforce the byte limit before parsing or dispatching either local JSON protocol. */
export async function readJson(
  req: IncomingMessage,
  res: ServerResponse,
  limit: number,
): Promise<{ value: unknown } | undefined> {
  const body = await readBody(req, res, limit, "drain");
  if (body === undefined) return;
  try {
    return { value: JSON.parse(body.toString()) as unknown };
  } catch {
    json(res, 400, { error: "Invalid JSON" });
  }
}

export function json(res: ServerResponse, status: number, body: unknown = null) {
  if (res.destroyed) return;
  res
    .writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    })
    .end(JSON.stringify(body));
}
