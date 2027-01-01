export interface Wallpaper {
  blob: Blob;
  width: number;
  height: number;
  originalSize: number;
}

// Read on startup, write a transcoded image on selection, delete on explicit clear.
// Wait for commit, since the write request can succeed before a quota abort.
export async function storedWallpaper(value?: Wallpaper | null): Promise<Wallpaper | null> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("yaat-appearance", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("preferences");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(new Error("Cannot open wallpaper storage", { cause: request.error }));
  });
  try {
    return await new Promise<Wallpaper | null>((resolve, reject) => {
      const transaction = db.transaction(
        "preferences",
        value === undefined ? "readonly" : "readwrite",
      );
      const store = transaction.objectStore("preferences");
      const read = value === undefined ? store.get("wallpaper") : null;
      if (value === null) store.delete("wallpaper");
      else if (value) store.put(value, "wallpaper");
      transaction.onabort = () =>
        reject(new Error("Wallpaper transaction failed", { cause: transaction.error }));
      transaction.oncomplete = () => {
        const saved = (read?.result as Wallpaper | undefined) ?? value ?? null;
        if (
          saved !== null &&
          (!(saved.blob instanceof Blob) ||
            !["image/webp", "image/jpeg"].includes(saved.blob.type) ||
            !Number.isFinite(saved.width) ||
            !Number.isFinite(saved.height) ||
            !Number.isFinite(saved.originalSize))
        ) {
          reject(new Error("Invalid wallpaper record"));
        } else resolve(saved);
      };
    });
  } finally {
    db.close();
  }
}
