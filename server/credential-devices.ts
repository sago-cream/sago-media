import type { Database } from "bun:sqlite";
import { now } from "./shared";

export function normalizedDeviceName(deviceName: string) {
  return deviceName.trim().replace(/\s+\((?:darwin|linux|win32)\)$/i, "");
}

export function deviceKey(deviceName: string) {
  return normalizedDeviceName(deviceName).normalize("NFKC").toLowerCase();
}

export function migrateCredentialDevices(database: Database) {
  const columns = database.query("PRAGMA table_info(credentials)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "device_key")) database.exec("ALTER TABLE credentials ADD COLUMN device_key TEXT");

  // The unique index is created only after the backfill succeeds. Older
  // writers can still insert NULL keys, which SQLite permits in a unique index.
  const migrated = database.query("SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'credentials' AND name = 'credentials_active_device'").get();
  if (migrated && !database.query("SELECT 1 FROM credentials WHERE device_key IS NULL LIMIT 1").get()) return;

  database.transaction(() => {
    // A newer unkeyed row may take an older row's key before we revoke it.
    // Restore uniqueness in the same transaction so no partial state is visible.
    database.exec("DROP INDEX IF EXISTS credentials_active_device");
    const credentials = database.query("SELECT id, github_id, device_name, revoked_at FROM credentials ORDER BY created_at DESC, id DESC").all() as Array<{ id: string; github_id: string; device_name: string; revoked_at: string | null }>;
    const activeDevices = new Set<string>();
    for (const credential of credentials) {
      const name = normalizedDeviceName(credential.device_name);
      const key = deviceKey(name);
      const identity = `${credential.github_id}\0${key}`;
      const revokedAt = credential.revoked_at ?? (activeDevices.has(identity) ? now() : null);
      if (!revokedAt) activeDevices.add(identity);
      database.query("UPDATE credentials SET device_name = ?, device_key = ?, revoked_at = ? WHERE id = ?").run(name, key, revokedAt, credential.id);
    }
    database.exec("CREATE UNIQUE INDEX credentials_active_device ON credentials(github_id, device_key) WHERE revoked_at IS NULL");
  })();
}
