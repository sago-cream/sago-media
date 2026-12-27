import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { migrateCredentialDevices } from "./credential-devices";

let db: Database;
function fixture() {
  db = new Database(":memory:");
  db.exec(`
    CREATE TABLE credentials (
      id TEXT PRIMARY KEY, github_id TEXT, device_name TEXT, created_at TEXT, revoked_at TEXT
    );
    INSERT INTO credentials VALUES
      ('old', '1', 'Ｍac (darwin)', '2026-01-01', NULL),
      ('new', '1', 'Mac', '2026-01-02', NULL),
      ('other', '2', 'Mac', '2026-01-02', NULL);
  `);
  migrateCredentialDevices(db);
}
afterEach(() => db.close());

const active = () => db.query("SELECT id, device_name, device_key FROM credentials WHERE revoked_at IS NULL ORDER BY id").all();
const expected = [
  { id: "new", device_name: "Mac", device_key: "mac" },
  { id: "other", device_name: "Mac", device_key: "mac" },
];

test("backfill legacy devices and avoid rewrites on restart", () => {
  fixture();
  expect(active()).toEqual(expected);
  const changes = db.query("SELECT total_changes() AS writes");
  const before = changes.get();
  migrateCredentialDevices(db);
  expect(changes.get()).toEqual(before);
  db.exec("UPDATE credentials SET device_key = NULL WHERE id = 'old'");
  migrateCredentialDevices(db);
  expect(db.query("SELECT device_key FROM credentials WHERE id = 'old'").get()).toEqual({ device_key: "mac" });
});

test("an unchanged newer device still revokes a duplicate with a stale key", () => {
  fixture();
  db.exec("UPDATE credentials SET device_key = 'stale', revoked_at = NULL WHERE id = 'old'");
  migrateCredentialDevices(db);
  expect(active()).toEqual(expected);
  expect(db.query("SELECT device_key FROM credentials WHERE id = 'old'").get()).toEqual({ device_key: "mac" });
});

test("normalize dashboard names even when the key already matches", () => {
  fixture();
  db.exec("UPDATE credentials SET device_name = 'Mac (linux)' WHERE id = 'new'");
  migrateCredentialDevices(db);
  expect(active()).toEqual(expected);
});

test("a newer missing key that collides still fails and rolls back prior updates", () => {
  fixture();
  db.exec(`
    INSERT INTO credentials VALUES ('latest', '1', 'Mac', '2026-01-03', NULL, NULL);
    UPDATE credentials SET device_name = 'Mac (linux)', created_at = '2026-01-04' WHERE id = 'other';
  `);
  const before = active();
  expect(() => migrateCredentialDevices(db)).toThrow(/UNIQUE constraint failed/);
  expect(active()).toEqual(before);
  db.exec("DELETE FROM credentials WHERE id = 'latest'");
  migrateCredentialDevices(db);
  expect(active()).toEqual(expected);
});

test("preserve failure from an update trigger even on unchanged rows", () => {
  fixture();
  db.exec("CREATE TRIGGER fault BEFORE UPDATE ON credentials BEGIN SELECT raise(ABORT, 'injected'); END");
  expect(() => migrateCredentialDevices(db)).toThrow(/injected/);
  expect(active()).toEqual(expected);
});
