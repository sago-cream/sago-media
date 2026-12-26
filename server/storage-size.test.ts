import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storageSize } from "./storage-size";

test("share scans, reuse immutable prefixes, reconcile, and track publishes and pruning", async () => {
  const root = await mkdtemp(join(tmpdir(), "media-size-"));
  try {
    const path = join(root, "aa");
    await mkdir(path);
    const file = join(path, "a".repeat(64) + ".png");
    await writeFile(file, "abc");
    await writeFile(join(path, "ignored"), "skip");
    const size = storageSize(root);
    const pending = size();
    expect(size()).toBe(pending);
    expect(await pending).toBe(3);
    const reconcile = storageSize(root, 0);
    expect(await reconcile()).toBe(3);
    await writeFile(file, "abcdef");
    expect(await size()).toBe(3);
    expect(await reconcile()).toBe(6);
    await utimes(path, 1, 1);
    expect(await size()).toBe(6);
    await rm(file);
    expect(await size()).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
