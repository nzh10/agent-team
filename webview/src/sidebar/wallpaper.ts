import { storedWallpaper, type Wallpaper } from "./wallpaperStore";

export { storedWallpaper, type Wallpaper };

export async function transcode(file: File): Promise<Wallpaper> {
  if (!file.type.startsWith("image/")) throw new Error("Expected an image");
  const image = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  try {
    const scale = Math.min(1, 2048 / Math.max(image.width, image.height));
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Cannot draw image");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
  } finally {
    image.close();
  }
  const encode = (type: string, quality: number) =>
    new Promise<Blob | null>((resolve) => {
      // Browsers can silently encode PNG if the requested format is unsupported.
      canvas.toBlob((blob) => resolve(blob?.type === type ? blob : null), type, quality);
    });
  const blob = (await encode("image/webp", 0.85)) ?? (await encode("image/jpeg", 0.86));
  if (!blob) throw new Error("Cannot encode image");
  return { blob, width: canvas.width, height: canvas.height, originalSize: file.size };
}
