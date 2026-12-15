import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

// Uploads publish immutable content-addressed files. A publish or prune
// changes the containing directory even when it happens outside this process.
export function storageSize(root: string, reconcileMs = 900_000) {
  const cache = new Map<string, { stamp: string; bytes: number; checked: number }>();
  let pending: Promise<number> | undefined;

  async function measure() {
    let bytes = 0;
    const directories = await readdir(root, { withFileTypes: true });
    for (const prefix of directories) {
      if (!prefix.isDirectory() || !/^[0-9a-f]{2}$/.test(prefix.name)) continue;
      const path = join(root, prefix.name);
      const metadata = await stat(path, { bigint: true });
      const stamp = `${metadata.ino}:${metadata.mtimeNs}:${metadata.ctimeNs}`;
      const previous = cache.get(path);
      const checked = Date.now();
      if (previous?.stamp === stamp && checked - previous.checked < reconcileMs) {
        bytes += previous.bytes;
        continue;
      }
      let subtotal = 0;
      for (const file of await readdir(path, { withFileTypes: true })) {
        if (file.isFile() && /^[0-9a-f]{64}\.(gif|jpe?g|mp4|png|webm|webp)$/.test(file.name)) {
          subtotal += (await stat(join(path, file.name))).size;
        }
      }
      cache.set(path, { stamp, bytes: subtotal, checked });
      bytes += subtotal;
    }
    return bytes;
  }

  let lastTotal = 0;
  return () => pending ??= measure()
    .then(total => lastTotal = total)
    .catch(error => {
      console.warn("Media storage measurement failed", error);
      return lastTotal;
    })
    .finally(() => { pending = undefined; });
}
