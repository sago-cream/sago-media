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

  const credentials = database.query("SELECT id, github_id, device_name, device_key, revoked_at FROM credentials ORDER BY created_at DESC, id DESC").all() as Array<{ id: string; github_id: string; device_name: string; device_key: string | null; revoked_at: string | null }>;
  // Even a no-op update can have side effects when a trigger is installed.
  const hasTriggers = database.query("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'credentials' LIMIT 1").get();
  const activeDevices = new Set<string>();
  database.transaction(() => {
    for (const credential of credentials) {
      const name = normalizedDeviceName(credential.device_name);
      const key = deviceKey(name);
      const identity = `${credential.github_id}\0${key}`;
      const revokedAt = credential.revoked_at ?? (activeDevices.has(identity) ? now() : null);
      if (!revokedAt) activeDevices.add(identity);
      // Unchanged winners must still participate in duplicate detection above.
      if (!hasTriggers && name === credential.device_name && key === credential.device_key && revokedAt === credential.revoked_at) continue;
      database.query("UPDATE credentials SET device_name = ?, device_key = ?, revoked_at = ? WHERE id = ?").run(name, key, revokedAt, credential.id);
    }
  })();
  database.exec("CREATE UNIQUE INDEX IF NOT EXISTS credentials_active_device ON credentials(github_id, device_key) WHERE revoked_at IS NULL");
}
