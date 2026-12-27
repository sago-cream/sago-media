import { expect, setSystemTime } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Run in a dedicated process so the fake clock and database stay local.
const root = mkdtempSync(join(tmpdir(), "legacy-upload-"));
try {
  process.env.MEDIA_ROOT = root;
  process.env.MEDIA_STATE_DIR = join(root, ".service");
  process.env.MEDIA_MAX_CONCURRENT_UPLOADS = "1";
  const { database } = await import("../server/database");
  const { digest } = await import("../server/shared");
  const { upload, runningJobs, hasUploadCapacity } = await import("../server/uploads");
  const token = "x".repeat(48);
  database.query("INSERT INTO credentials(id,token_hash,github_id,github_login,device_name,scope,created_at) VALUES ('test',?,'1','owner','device','upload:any',?)").run(digest(token), new Date().toISOString());
  const request = () => new Request("https://example.test/v1/uploads", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "X-Media-Filename": "test.png", "Content-Length": "2" },
    body: "x",
  });

  const work = Promise.resolve();
  runningJobs.add(work);
  expect((await upload(request())).status).toBe(429);
  runningJobs.delete(work);

  setSystemTime(new Date("2026-01-01T23:59:00Z"));
  const pending = upload(request());
  expect(hasUploadCapacity()).toBe(false);
  expect(database.query("SELECT date FROM usage").get()).toEqual({ date: "2026-01-01" });
  setSystemTime(new Date("2026-01-02T00:01:00Z"));
  expect((await pending).status).toBe(400);
  expect(database.query("SELECT * FROM usage").get()).toBeNull();
  expect(hasUploadCapacity()).toBe(true);

  // A late failure must not consume yesterday's quota or refund today's uploads.
  database.exec(`INSERT INTO usage(date,actor,bytes,uploads) VALUES
    ('2026-01-02','test',100,2), ('2026-01-03','test',900,3)`);
  const usage = database.query("SELECT date, bytes, uploads FROM usage WHERE actor = 'test' ORDER BY date");
  const before = usage.values();
  setSystemTime(new Date("2026-01-02T23:59:59Z"));
  const crossingMidnight = upload(request());
  expect(usage.values()).toEqual([["2026-01-02", 102, 3], ["2026-01-03", 900, 3]]);
  setSystemTime(new Date("2026-01-03T00:00:01Z"));
  expect((await crossingMidnight).status).toBe(400);
  expect(usage.values()).toEqual(before);
  database.close();
} finally {
  rmSync(root, { recursive: true, force: true });
}
