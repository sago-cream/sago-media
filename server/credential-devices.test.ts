import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { migrateCredentialDevices } from "./credential-devices";

test("skip completed device migrations but backfill missing keys", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE credentials (
      id TEXT PRIMARY KEY, github_id TEXT, device_name TEXT, created_at TEXT, revoked_at TEXT
    );
    INSERT INTO credentials VALUES
      ('old', '1', 'Mac (darwin)', '2026-01-01', NULL),
      ('new', '1', 'Mac', '2026-01-02', NULL);
  `);
  migrateCredentialDevices(db);
  expect(db.query("SELECT id, device_key, revoked_at IS NULL AS active FROM credentials ORDER BY id").all()).toEqual([
    { id: "new", device_key: "mac", active: 1 },
    { id: "old", device_key: "mac", active: 0 },
  ]);

  const changes = db.query("SELECT total_changes() AS writes");
  const before = changes.get();
  migrateCredentialDevices(db);
  expect(changes.get()).toEqual(before);

  db.exec("UPDATE credentials SET device_key = NULL WHERE id = 'old'");
  migrateCredentialDevices(db);
  expect(db.query("SELECT device_key FROM credentials WHERE id = 'old'").get()).toEqual({ device_key: "mac" });
  db.exec("INSERT INTO credentials VALUES ('latest', '1', 'Mac', '2026-01-03', NULL, NULL)");
  migrateCredentialDevices(db);
  expect(db.query("SELECT id FROM credentials WHERE revoked_at IS NULL").all()).toEqual([{ id: "latest" }]);
  expect(() => db.exec("UPDATE credentials SET revoked_at = NULL WHERE id = 'new'")).toThrow();
  db.close();
});
