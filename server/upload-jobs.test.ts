import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";

const directory = mkdtempSync(join(tmpdir(), "sago-jobs-test-"));
const root = join(directory, "media");
const gate = join(directory, "blocked");
const callsFile = join(directory, "calls");
const token = "test-owner-token-abcdefghijklmnopqrstuvwxyz-123456";
const secondDeviceToken = "test-second-device-abcdefghijklmnopqrstuvwxyz-123456";
const otherToken = "test-other-token-abcdefghijklmnopqrstuvwxyz-123456";
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
let process: ReturnType<typeof Bun.spawn>;
let database: Database;
let origin: string;
let port: number;

async function waitFor(check: () => Promise<boolean> | boolean, seconds = 8) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) { if (await check()) return; await Bun.sleep(50); }
  throw new Error("Timed out waiting for test state");
}
async function start() {
  process = Bun.spawn([Bun.which("bun")!, "server/index.ts"], { env: {
    ...Bun.env, PORT: String(port), MEDIA_ROOT: root, MEDIA_UPLOAD_COMMAND: join(directory, "uploader"),
    MEDIA_BASE_URL: "https://media.example.test", MEDIA_PUBLIC_URL: origin,
    MEDIA_GITHUB_CLIENT_ID: "test", MEDIA_GITHUB_CLIENT_SECRET: "test", MEDIA_OWNER_GITHUB_ID: "1",
    MEDIA_UPLOAD_TIMEOUT_MS: "1000", MEDIA_MAX_CONCURRENT_UPLOADS: "1", MEDIA_DAILY_UPLOADS_PER_TOKEN: "20",
    MEDIA_DAILY_BYTES_PER_TOKEN: "1000000", MEDIA_MAX_REQUEST_BYTES: "1000000",
    TEST_GATE: gate, TEST_CALLS_FILE: callsFile,
  }, stdout: "ignore", stderr: "inherit" });
  await waitFor(async () => { try { return (await fetch(origin + "/health")).ok; } catch { return false; } });
}
async function stop() { process.kill("SIGTERM"); await process.exited; }
function headers(body: string, id: string, credential = token) {
  return { Authorization: `Bearer ${credential}`, "Idempotency-Key": id, "X-Media-Filename": "test.png", "X-Media-SHA256": digest(body), "Content-Type": "application/octet-stream" };
}
async function create(body: string, id = randomUUID(), credential = token) {
  return fetch(origin + "/v1/upload-jobs", { method: "POST", headers: headers(body, id, credential), body });
}
async function status(id: string, credential = token) {
  return fetch(origin + "/v1/upload-jobs/" + id, { headers: { Authorization: `Bearer ${credential}` } });
}
async function terminal(id: string) {
  let result: any;
  await waitFor(async () => { result = await (await status(id)).json(); return ["ready", "failed"].includes(result.status); });
  return result;
}

beforeAll(async () => {
  const socket = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  port = socket.port!; origin = `http://127.0.0.1:${port}`; socket.stop(true);
  writeFileSync(callsFile, "");
  writeFileSync(join(directory, "uploader"), `#!/usr/bin/env bun
import {appendFileSync,existsSync,mkdirSync,readFileSync,writeFileSync} from "node:fs";
import {createHash} from "node:crypto";
const data=readFileSync(process.argv[2]);
appendFileSync(process.env.TEST_CALLS_FILE,data.toString()+"\\n");
const deadline = Date.now() + 5000;
while (existsSync(process.env.TEST_GATE) && Date.now() < deadline) await Bun.sleep(10);
if(data.toString()==="fail"){console.error("Invalid test media");process.exit(1);}
const hash=createHash("sha256").update(data).digest("hex");
const prefix=hash.slice(0,2);
mkdirSync(process.env.MEDIA_ROOT+"/"+prefix,{recursive:true});
writeFileSync(process.env.MEDIA_ROOT+"/"+prefix+"/"+hash+".png",data);
console.log("![Media](https://media.example.test/"+prefix+"/"+hash+".png)");
`, { mode: 0o755 });
  await start();
  database = new Database(join(root, ".service/media.sqlite"));
  for (const [id, credential, github] of [["owner", token, "1"], ["other", otherToken, "2"], ["second", secondDeviceToken, "1"]]) {
    database.query("INSERT INTO credentials(id,token_hash,github_id,github_login,device_name,device_key,scope,created_at) VALUES (?,?,?,?,?,?,?,?)").run(id, digest(credential), github, id, id, id, "upload:any", new Date().toISOString());
  }
});
function ownerUploads() {
  return database.query("SELECT SUM(uploads) FROM usage WHERE actor = 'owner'").values()[0][0];
}

beforeEach(() => {
  rmSync(gate, { force: true });
  // Preserve a prior charge so an excessive refund is observable in isolation.
  database.exec("DELETE FROM usage");
  database.query("INSERT INTO usage(date,actor,bytes,uploads) VALUES (?, 'owner', 1, 1)").run(new Date().toISOString().slice(0, 10));
});
afterAll(async () => { await stop(); database?.close(); rmSync(directory, { recursive: true, force: true }); });

test("acknowledges saved input promptly, completes only after storage, and deduplicates retries", async () => {
  writeFileSync(gate, "");
  const id = randomUUID(); const body = "success"; const before = Date.now();
  const accepted = await create(body, id);
  expect(accepted.status).toBe(202);
  expect(Date.now() - before).toBeLessThan(1000);
  expect((await accepted.json() as any).result).toBeUndefined();
  expect((await (await status(id)).json() as any).status).not.toBe("ready");
  // The uploader records its input before waiting at the storage gate.
  await waitFor(() => readFileSync(callsFile, "utf8").split("\n").includes(body));
  const processing = await (await status(id)).json() as { status: string; result?: unknown };
  expect(processing.status).toBe("processing");
  expect(processing.result).toBeUndefined();
  expect((await create(body, id)).status).toBe(202);
  expect((await create("changed", id)).status).toBe(409);
  expect((await status(id, otherToken)).status).toBe(404);
  rmSync(gate);
  const result = await terminal(id);
  expect(result.status).toBe("ready");
  expect(readFileSync(join(root, new URL(result.result.url).pathname), "utf8")).toBe(body);
  expect((await create(body, id, otherToken)).status).toBe(409);
  const secondPoll = await status(id, secondDeviceToken);
  expect(secondPoll.status).toBe(200);
  expect(await secondPoll.json()).toEqual(result);
  expect(await (await create(body, id, secondDeviceToken)).json()).toEqual(result);
  rmSync(join(root, new URL(result.result.url).pathname));
  const polled = await (await status(id)).json();
  expect(polled).toMatchObject({ status: "failed" });
  expect(await (await create(body, id)).json()).toEqual(polled);
  expect(await (await create(body, id, secondDeviceToken)).json()).toEqual(polled);
  expect(database.query("SELECT * FROM usage WHERE actor = 'second'").get()).toBeNull();
  expect(readFileSync(callsFile, "utf8").split("\n").filter(line => line === body)).toHaveLength(1);
  expect(ownerUploads()).toBe(2);
});

test("rejects checksum mismatches and releases the original day's quota", async () => {
  const id = randomUUID();
  const result = await fetch(origin + "/v1/upload-jobs", { method: "POST", headers: headers("different", id), body: "body" });
  expect(result.status).toBe(422);
  expect((await terminal(id)).status).toBe("failed");
  expect(ownerUploads()).toBe(1);
});

test("reports processing failures and deadlines without ever returning ready", async () => {
  const bad = await (await create("fail")).json() as any;
  expect((await terminal(bad.id)).error).toContain("Invalid test media");
  writeFileSync(gate, "");
  const slow = await (await create("timeout")).json() as any;
  const result = await terminal(slow.id);
  expect(result.status).toBe("failed");
  expect(result.error).toContain("timed out");
  expect(ownerUploads()).toBe(1);
});

test("recovers accepted jobs after a server restart without a second upload or quota charge", async () => {
  writeFileSync(gate, "");
  const id = randomUUID();
  expect((await create("restart", id)).status).toBe(202);
  await waitFor(() => (database.query("SELECT status FROM upload_jobs WHERE id = ?").get(id) as any).status === "processing");
  await stop();
  rmSync(gate);
  await start();
  expect((await terminal(id)).status).toBe("ready");
  expect(ownerUploads()).toBe(2);
  expect((await create("restart", id)).status).toBe(202);
  expect(ownerUploads()).toBe(2);
});

test("recovers processing rows after a crash and refunds only the exhausted reservation", async () => {
  await stop();
  // Graceful shutdown requeues work. Seed the durable state left without that cleanup.
  const retry = randomUUID();
  const exhausted = randomUUID();
  const rotated = randomUUID();
  const spent = randomUUID();
  // The current owner token replaced this credential before the worker restarted.
  const oldToken = randomUUID();
  database.query(`INSERT INTO credentials
    (id,token_hash,github_id,github_login,device_name,device_key,scope,created_at,revoked_at)
    VALUES ('previous',?,'1','owner','owner','owner','upload:any','2000-01-01','2000-01-02')`).run(digest(oldToken));
  const usage = database.query("SELECT date, bytes, uploads FROM usage WHERE actor = 'owner' ORDER BY date");
  const prior = usage.values();
  const staged = (id: string) => join(root, ".service", "upload-jobs", id);
  const insert = database.query(`INSERT INTO upload_jobs
    (id,credential_id,filename,extension,bytes,sha256,quota_date,status,attempts,created_at,updated_at)
    VALUES (?,?,'test.png','png',?,?,'2000-01-01','processing',?,?,?)`);
  for (const [id, actor, body, attempts] of [
    [retry, "owner", "resume", 1], [exhausted, "owner", "spent", 3],
    [rotated, "previous", "rotate", 1], [spent, "previous", "expired", 3],
  ] as const) {
    mkdirSync(staged(id), { recursive: true });
    writeFileSync(join(staged(id), "input.png"), body);
    insert.run(id, actor, body.length, digest(body), attempts, Date.now(), Date.now());
  }
  // The original day also contains an unrelated 100-byte upload.
  database.exec("INSERT INTO usage(date,actor,bytes,uploads) VALUES ('2000-01-01','owner',111,3), ('2000-01-01','previous',13,2)");
  await start();

  const result = await terminal(retry);
  expect(result.status).toBe("ready");
  expect(readFileSync(join(root, new URL(result.result.url).pathname), "utf8")).toBe("resume");
  expect((await terminal(exhausted)).error).toContain("interrupted repeatedly");
  expect((await status(rotated, oldToken)).status).toBe(401);
  const recovered = await terminal(rotated);
  expect(recovered.status).toBe("ready");
  expect(await (await create("rotate", rotated)).json()).toEqual(recovered);
  expect((await terminal(spent)).error).toContain("interrupted repeatedly");
  expect(database.query("SELECT date, bytes, uploads FROM usage WHERE actor = 'previous'").values()).toEqual([["2000-01-01", 6, 1]]);
  expect(usage.values()).toEqual([["2000-01-01", 106, 2], ...prior]);
  expect(existsSync(staged(retry))).toBe(false);
  expect(existsSync(staged(exhausted))).toBe(false);
});

test("old clients receive a readable update instruction before processing any bytes", async () => {
  const result = await fetch(origin + "/v1/uploads", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "legacy" });
  expect(result.status).toBe(426);
  expect(result.headers.get("Content-Type")).toContain("text/plain");
  expect(await result.text()).toContain("https://github.com/sago-cream/sago-drop/releases/latest");
  expect(readFileSync(callsFile, "utf8")).not.toContain("legacy");
});

test("refunds a failed reservation against its original date", async () => {
  const id = randomUUID();
  database.transaction(() => {
    database.query("INSERT INTO usage(date,actor,bytes,uploads) VALUES ('2000-01-01','owner',4,1)").run();
    database.query("INSERT INTO upload_jobs(id,credential_id,filename,extension,bytes,sha256,quota_date,status,attempts,created_at,updated_at) VALUES (?,'owner','old.png','png',4,?,'2000-01-01','queued',3,?,?)").run(id, digest("date"), Date.now(), Date.now());
  })();
  expect((await terminal(id)).status).toBe("failed");
  expect(database.query("SELECT * FROM usage WHERE date = '2000-01-01'").get()).toBeNull();
  expect(ownerUploads()).toBe(1);
});

test("restarts an interrupted, unacknowledged transfer with the same ID", async () => {
  await stop();
  const id = randomUUID();
  const body = "partial";
  const usage = database.query("SELECT date, bytes, uploads FROM usage WHERE actor = 'owner' ORDER BY date");
  const prior = usage.values();
  database.transaction(() => {
    const date = "2000-01-01";
    database.query("INSERT INTO usage(date,actor,bytes,uploads) VALUES (?, 'owner', ?, 2)").run(date, 100 + body.length);
    database.query("INSERT INTO upload_jobs(id,credential_id,filename,extension,bytes,sha256,quota_date,status,created_at,updated_at) VALUES (?,'owner','test.png','png',?,?,?,'receiving',?,?)").run(id, body.length, digest(body), date, Date.now(), Date.now());
  })();
  await start();
  expect((await status(id)).status).toBe(404);
  expect(usage.values()).toEqual([["2000-01-01", 100, 1], ...prior]);
  expect((await create(body, id)).status).toBe(202);
  expect((await terminal(id)).status).toBe("ready");
  expect(ownerUploads()).toBe(3);
});

async function partialTransfer(id: string, body: string, credential: string) {
  const socket = connect(port, "127.0.0.1");
  await new Promise<void>(resolve => socket.once("connect", resolve));
  socket.write(`POST /v1/upload-jobs HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${credential}\r\nIdempotency-Key: ${id}\r\nX-Media-Filename: test.png\r\nX-Media-SHA256: ${digest(body)}\r\nContent-Length: ${body.length}\r\n\r\nxxx`);
  await waitFor(() => Boolean(database.query("SELECT id FROM upload_jobs WHERE id = ?").get(id)));
  return socket;
}

test("retries a disconnected transfer from the prepared file without a stale reservation", async () => {
  const id = randomUUID();
  const body = "x".repeat(100);
  const socket = await partialTransfer(id, body, token);
  const duplicate = await create(body, id);
  socket.destroy();
  expect(duplicate.status).toBe(503);
  expect(duplicate.headers.get("Retry-After")).toBe("5");
  await waitFor(() => !database.query("SELECT id FROM upload_jobs WHERE id = ?").get(id));
  expect(ownerUploads()).toBe(1);
  expect((await create(body, id)).status).toBe(202);
  expect((await terminal(id)).status).toBe("ready");
  expect(ownerUploads()).toBe(2);
});

test("a replacement credential can retry an interrupted receipt without inheriting its charge", async () => {
  async function signIn() {
    const code = randomUUID();
    database.query(`INSERT INTO auth_requests
      (id,secret_hash,user_code,device_name,github_id,github_login,status,created_at,expires_at)
      VALUES (?,?,?,'Desk','3','desk','approved',?,?)`).run(code, digest(code), code, new Date().toISOString(), new Date(Date.now() + 60000).toISOString());
    const result = await fetch(origin + "/v1/auth/device/" + code, { headers: { Authorization: "Device " + code } });
    return (await result.json() as { token: string }).token;
  }

  const id = randomUUID();
  const body = "rotation";
  const first = await signIn();
  const socket = await partialTransfer(id, body, first);
  const retry = (credential: string) => fetch(origin + "/v1/upload-jobs", { method: "POST", headers: headers(body, id, credential), body });
  let replacement: string;
  try {
    replacement = await signIn();
    expect((await retry(first)).status).toBe(401);
    expect((await retry(replacement)).status).toBe(503);
  } finally { socket.destroy(); }

  await waitFor(() => !database.query("SELECT id FROM upload_jobs WHERE id = ?").get(id));
  const charges = database.query(`SELECT token_hash, bytes, uploads FROM usage
    JOIN credentials ON credentials.id = usage.actor WHERE github_id = '3'`);
  expect(charges.values()).toEqual([]);
  expect((await retry(replacement)).status).toBe(202);
  await waitFor(async () => (await (await status(id, replacement)).json() as { status: string }).status === "ready");
  expect(charges.values()).toEqual([[digest(replacement), body.length, 1]]);
});
