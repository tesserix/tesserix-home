import { expect, it, vi } from "vitest";
import { unzipSync } from "fflate";
import { writeArchive } from "./archive";

const files = [
  { id: "a", relativePath: "data/catalog.xlsx", sizeBytes: 3 },
  { id: "b", relativePath: "images/products/photo.jpg", sizeBytes: 2 },
];
it("writes one extractable ZIP, preserving folders and bytes across chunks", async () => {
  const chunks: Uint8Array[] = [];
  const read = vi.fn(async (_id: string, offset: number) => offset ? Uint8Array.of(3) : Uint8Array.of(1, 2));
  await writeArchive(files, read, async chunk => { chunks.push(chunk); }, vi.fn());
  const result = unzipSync(Buffer.concat(chunks));
  expect(Object.keys(result)).toEqual(files.map(f => f.relativePath));
  expect([...result[files[0].relativePath]]).toEqual([1, 2, 3]);
  expect([...result[files[1].relativePath]]).toEqual([1, 2]);
});
it.each(["../escape", "/absolute", "data/../a", "data\\bad", "data/catalog.xlsx"])("rejects unsafe or repeated names before reading %s", async relativePath => {
  const read = vi.fn();
  await expect(writeArchive([files[0], { ...files[1], relativePath }], read, vi.fn(), vi.fn())).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});
it("stops on a truncated download", async () => {
  await expect(writeArchive(files, async () => new Uint8Array(), vi.fn(), vi.fn())).rejects.toThrow();
});
