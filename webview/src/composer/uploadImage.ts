import { isUploadImage } from "../../../shared/ws-protocol";
import type { MessageAttachment } from "../domain/client";
import { restoreImages, type PendingImage, type UploadPart as Part } from "./uploadTypes";

export { restoreImages, type PendingImage };

const PART_BYTES = 3_700_000;
const PI_BYTES = 12 * 1024 * 1024;
type Rect = { x: number; y: number; width: number; height: number };

// The File survives draft edits and moves, including Box picks. Keep successful
// part URLs across a failed upload or send, but never beyond the source's lifetime.
const encoded = new WeakMap<File, Part[]>();

export async function cropImage(img: HTMLImageElement, rect: Rect, name: string) {
  const { draw, slice } = await import("./imageEncoding");
  // Keep ordinary selections lossless until send. Large crops must never
  // materialize a full-size intermediate canvas, even at capture time.
  if (Math.max(rect.width, rect.height) <= 2048)
    return new File([await draw(img, rect, 1, "lossless")], name, { type: "image/png" });
  const parts = await slice(img, rect, name, PART_BYTES);
  const preview = parts[0].blob;
  const file = new File([preview], name, { type: preview.type });
  encoded.set(file, parts);
  return file;
}

async function decode<T>(blob: Blob, read: (img: HTMLImageElement, rect: Rect) => Promise<T>) {
  const img = new Image();
  img.src = URL.createObjectURL(blob);
  try {
    await img.decode();
    return await read(img, { x: 0, y: 0, width: img.naturalWidth, height: img.naturalHeight });
  } finally {
    URL.revokeObjectURL(img.src);
  }
}

async function fitPi(parts: Part[]) {
  // A cancelled message carries URLs only. Reuse the original upload unless
  // the whole prompt actually needs a smaller representation.
  for (const part of parts) {
    if (part.blob) continue;
    const url = part.uploaded!.url;
    if (!isUploadImage(url)) throw Error("Invalid image upload URL");
    const response = await fetch(url);
    if (!response.ok) throw Error(`Could not read ${part.name}`);
    part.blob = await response.blob();
  }
  while (
    parts.reduce((sum, p) => sum + p.blob!.size, 0) > PI_BYTES ||
    parts.some((p) => p.blob!.size > PART_BYTES)
  ) {
    const largest = parts.reduce((a, b) => (a.blob!.size >= b.blob!.size ? a : b));
    const original = largest.blob!;
    const { draw } = await import("./imageEncoding");
    largest.blob = await decode(original, (img, rect) =>
      draw(
        img,
        rect,
        Math.min(0.75, 2000 / Math.max(rect.width, rect.height)),
        Math.min(PART_BYTES, original.size - 1),
      ),
    );
    largest.uploaded = undefined;
  }
}

export async function uploadImages(images: PendingImage[], crops: File[], usesPi: () => boolean) {
  const groups: Part[][] = [];
  for (const input of [...images, ...crops]) {
    if ("parts" in input) {
      groups.push(input.parts);
      continue;
    }
    const file = "file" in input ? input.file : input;
    let parts = encoded.get(file);
    if (!parts) {
      const { slice } = await import("./imageEncoding");
      parts = await decode(file, (img, rect) => slice(img, rect, file.name, PART_BYTES));
      encoded.set(file, parts);
    }
    groups.push(parts);
  }
  const parts = groups.flat();
  if (parts.length) {
    // A backend change may arrive while the original uploads are in flight.
    let pi = usesPi();
    for (;;) {
      if (pi) await fitPi(parts);
      for (const part of parts) part.uploaded ??= await uploadPart(part.name, part.blob!);
      if (pi || !usesPi()) break;
      pi = true;
    }
  }
  return groups.map((group) => group.map((part) => part.uploaded!));
}

async function uploadPart(name: string, blob: Blob): Promise<MessageAttachment> {
  const res = await fetch("upload", {
    method: "POST",
    headers: {
      "Content-Type": blob.type,
      "X-Filename": encodeURIComponent(name),
    },
    credentials: "include",
    body: blob,
  });
  if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
  const { url } = (await res.json()) as { url?: unknown };
  if (typeof url !== "string" || !isUploadImage(url)) throw Error("Invalid image upload response");
  return { name, url };
}

export async function uploadFile(file: File): Promise<MessageAttachment> {
  const res = await fetch(`api/upload?filename=${encodeURIComponent(file.name)}`, {
    method: "POST",
    credentials: "include",
    body: file,
  });
  if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
  const { url } = (await res.json()) as { url?: unknown };
  if (typeof url !== "string" || !url.startsWith("uploads/file-"))
    throw new Error("Invalid file upload response");
  return { name: file.name, url };
}
