import type { RequestFile } from "@/lib/onboarding-requests";

type Entry = Pick<RequestFile, "id" | "relativePath" | "sizeBytes">;
type ReadChunk = (id: string, offset: number, size: number) => Promise<Uint8Array>;
type Progress = (index: number) => void;

export async function writeArchive(
  files: readonly Entry[], read: ReadChunk, write: (chunk: Uint8Array) => Promise<void>, progress: Progress,
) {
  const names = new Set<string>();
  for (const { relativePath, sizeBytes } of files) {
    const key = relativePath.toLowerCase();
    if (sizeBytes <= 0 || names.has(key) || relativePath.includes("..") ||
        relativePath.split("/").some(part => !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(part))) {
      throw new Error("Invalid or duplicate archive entry");
    }
    names.add(key);
  }
  const { Zip, ZipPassThrough } = await import("fflate");
  // Images and workbooks are already compressed. Drain output after each
  // synchronous push so a slow disk cannot queue the entire request in memory.
  const pending: Uint8Array[] = [];
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    pending.push(chunk);
  });
  async function flush() {
    for (const chunk of pending) await write(chunk);
    pending.length = 0;
  }
  for (const [index, file] of files.entries()) {
    progress(index + 1);
    const entry = new ZipPassThrough(file.relativePath);
    zip.add(entry);
    let offset = 0;
    while (offset < file.sizeBytes) {
      const chunk = await read(file.id, offset, file.sizeBytes);
      offset += chunk.length;
      if (!chunk.length || offset > file.sizeBytes) throw new Error("Incomplete file");
      entry.push(chunk, offset === file.sizeBytes);
      await flush();
    }
  }
  zip.end();
  await flush();
}

type SaveWindow = Window & {
  showSaveFilePicker?: (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;
};

export async function saveArchive(
  name: string, files: readonly Entry[], read: ReadChunk, progress: Progress, signal: AbortSignal,
) {
  const handle = await (window as SaveWindow).showSaveFilePicker?.({ suggestedName: name });
  const stream = await handle?.createWritable();
  const parts: Blob[] = [];
  try {
    await writeArchive(files, read, async chunk => {
      signal.throwIfAborted();
      if (stream) await stream.write(chunk as Uint8Array<ArrayBuffer>);
      else parts.push(new Blob([chunk as Uint8Array<ArrayBuffer>]));
    }, progress);
    signal.throwIfAborted();
    if (stream) return await stream.close();
    const anchor = document.createElement("a");
    anchor.href = URL.createObjectURL(new Blob(parts, { type: "application/zip" }));
    anchor.download = name;
    setTimeout(() => URL.revokeObjectURL(anchor.href), 60000);
    anchor.click();
  } catch (error) {
    await stream?.abort().catch(() => {});
    throw error;
  }
}
