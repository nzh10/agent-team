import type { MessageAttachment } from "../domain/client";

export type UploadPart = { name: string; blob?: Blob; uploaded?: MessageAttachment };
export type PendingImage = { kind: "image"; preview: string; name: string } & (
  { file: File } | { file: null; parts: UploadPart[] }
);

export function restoreImages(images: MessageAttachment[]): PendingImage[] {
  const result: PendingImage[] = [];
  for (let i = 0; i < images.length;) {
    const first = images[i];
    const start = /^(.+) \(1\/([2-8])\)\.(?:jpg|png)$/.exec(first.name);
    const count = Number(start?.[2] ?? 1);
    let run = images.slice(i, i + count);
    if (
      start &&
      (run.length !== count ||
        !run.every(({ name }, j) => {
          const stem = `${start[1]} (${j + 1}/${count})`;
          return name === `${stem}.jpg` || name === `${stem}.png`;
        }))
    )
      run = [first];
    result.push({
      kind: "image",
      file: null,
      preview: first.url,
      name: run.length > 1 ? start![1] : first.name,
      parts: run.map((uploaded) => ({ name: uploaded.name, uploaded })),
    });
    i += run.length;
  }
  return result;
}
