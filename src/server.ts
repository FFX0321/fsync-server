import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, link, open, unlink } from "node:fs/promises";
import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import Database from "better-sqlite3";

const DEFAULT_MAX_UPLOAD_BYTES = 1024 * 1024 * 1024;
const MAX_JSON_BYTES = 16 * 1024;
const CHANGE_PAGE_SIZE = 1000;

type Entry = {
  id: string;
  path_key: string;
  path: string;
  revision: number;
  sha256: string | null;
  size: number;
  deleted: number;
  updated_at: string;
};

type Version = {
  path: string;
  revision: number;
  sha256: string | null;
  size: number;
  deleted: number;
  created_at: string;
};

type Change = {
  seq: number;
  path: string;
  revision: number;
  sha256: string | null;
  size: number;
  deleted: number;
  created_at: string;
};

type ServerOptions = {
  dataDir: string;
  token: string;
  maxUploadBytes?: number;
};

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function apiError(status: number, code: string, message: string): never {
  throw new ApiError(status, code, message);
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: Record<string, unknown>,
): void {
  const bytes = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": bytes.byteLength,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(bytes);
}

function validatePath(value: string | null): { path: string; key: string } {
  if (!value) {
    return apiError(400, "INVALID_PATH", "A relative file path is required.");
  }
  const filePath = value.normalize("NFC");
  const segments = filePath.split("/");
  if (
    Buffer.byteLength(filePath, "utf8") > 1024 ||
    filePath.startsWith("/") ||
    filePath.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(filePath) ||
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === "." ||
        segment === ".." ||
        segment.toLowerCase() === ".obsidian" ||
        /[<>:"|?*]/.test(segment) ||
        /[. ]$/.test(segment) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment),
    )
  ) {
    return apiError(400, "INVALID_PATH", "The file path is not portable or is excluded.");
  }
  return { path: filePath, key: filePath.toLowerCase() };
}

function parseRevision(value: string | string[] | undefined): number {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) {
    return apiError(400, "INVALID_BASE_REVISION", "X-Base-Revision must be a non-negative integer.");
  }
  const revision = Number(value);
  if (!Number.isSafeInteger(revision)) {
    return apiError(400, "INVALID_BASE_REVISION", "The base revision is out of range.");
  }
  return revision;
}

function parseCursor(value: string | null): number {
  if (value === null) return 0;
  if (!/^(0|[1-9]\d*)$/.test(value)) {
    return apiError(400, "INVALID_CURSOR", "The cursor must be a non-negative integer.");
  }
  const cursor = Number(value);
  if (!Number.isSafeInteger(cursor)) {
    return apiError(400, "INVALID_CURSOR", "The cursor is out of range.");
  }
  return cursor;
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > MAX_JSON_BYTES) {
      return apiError(413, "REQUEST_TOO_LARGE", "The JSON request is too large.");
    }
    chunks.push(bytes);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return apiError(400, "INVALID_JSON", "The request body must be valid JSON.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return apiError(400, "INVALID_JSON", "The request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

function entryDto(entry: Entry): Record<string, unknown> {
  return {
    path: entry.path,
    revision: entry.revision,
    sha256: entry.sha256,
    size: entry.size,
    deleted: entry.deleted === 1,
    updatedAt: entry.updated_at,
  };
}

async function removeTempFile(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function createSyncServer(options: ServerOptions): Promise<Server> {
  if (Buffer.byteLength(options.token, "utf8") < 32) {
    throw new Error("SYNC_API_TOKEN must be at least 32 bytes.");
  }
  const maxUploadBytes = options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  if (!Number.isSafeInteger(maxUploadBytes) || maxUploadBytes < 1) {
    throw new Error("maxUploadBytes must be a positive safe integer.");
  }

  const dataDir = path.resolve(options.dataDir);
  const objectDir = path.join(dataDir, "objects");
  const tempDir = path.join(dataDir, "tmp");
  await Promise.all([mkdir(objectDir, { recursive: true }), mkdir(tempDir, { recursive: true })]);

  const db = new Database(path.join(dataDir, "metadata.sqlite"));
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = FULL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS entries (
      id TEXT PRIMARY KEY,
      path_key TEXT NOT NULL UNIQUE,
      path TEXT NOT NULL,
      revision INTEGER NOT NULL,
      sha256 TEXT,
      size INTEGER NOT NULL,
      deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS versions (
      entry_id TEXT NOT NULL REFERENCES entries(id),
      revision INTEGER NOT NULL,
      path TEXT NOT NULL,
      sha256 TEXT,
      size INTEGER NOT NULL,
      deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
      created_at TEXT NOT NULL,
      PRIMARY KEY (entry_id, revision)
    );
    CREATE TABLE IF NOT EXISTS changes (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL,
      revision INTEGER NOT NULL,
      sha256 TEXT,
      size INTEGER NOT NULL,
      deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
      created_at TEXT NOT NULL
    );
  `);

  const getEntry = db.prepare("SELECT * FROM entries WHERE path_key = ?");
  const getVersion = db.prepare(
    "SELECT versions.* FROM versions JOIN entries ON entries.id = versions.entry_id WHERE entries.path_key = ? AND versions.revision = ?",
  );
  const addVersion = db.prepare(
    "INSERT INTO versions (entry_id, revision, path, sha256, size, deleted, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const addChange = db.prepare(
    "INSERT INTO changes (path, revision, sha256, size, deleted, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const updateEntry = db.prepare(
    "UPDATE entries SET path = ?, revision = ?, sha256 = ?, size = ?, deleted = ?, updated_at = ? WHERE id = ?",
  );
  const insertEntry = db.prepare(
    "INSERT INTO entries (id, path_key, path, revision, sha256, size, deleted, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );

  function currentEntry(key: string): Entry | undefined {
    return getEntry.get(key) as Entry | undefined;
  }

  function requireExpectedRevision(entry: Entry | undefined, expected: number): void {
    const actual = entry?.revision ?? 0;
    if (actual !== expected) {
      apiError(409, "REVISION_CONFLICT", "The server revision no longer matches the supplied base revision.");
    }
  }

  function recordVersion(
    entryId: string,
    revision: number,
    filePath: string,
    sha256: string | null,
    size: number,
    deleted: boolean,
    now: string,
  ): void {
    const deletedValue = deleted ? 1 : 0;
    addVersion.run(entryId, revision, filePath, sha256, size, deletedValue, now);
    addChange.run(filePath, revision, sha256, size, deletedValue, now);
  }

  function authenticated(request: IncomingMessage): boolean {
    const header = request.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
    const supplied = Buffer.from(header.slice(7), "utf8");
    const expected = Buffer.from(options.token, "utf8");
    return supplied.byteLength === expected.byteLength && timingSafeEqual(supplied, expected);
  }

  async function storeUpload(
    request: IncomingMessage,
    filePath: string,
  ): Promise<{ tempPath: string; sha256: string; size: number }> {
    const contentLength = request.headers["content-length"];
    if (contentLength !== undefined) {
      const declared = Number(contentLength);
      if (!Number.isSafeInteger(declared) || declared < 0) {
        return apiError(400, "INVALID_CONTENT_LENGTH", "Content-Length is invalid.");
      }
      if (declared > maxUploadBytes) {
        return apiError(413, "FILE_TOO_LARGE", "The file exceeds the configured upload limit.");
      }
    }

    const tempPath = path.join(tempDir, randomUUID());
    const hash = createHash("sha256");
    let size = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.byteLength;
        if (size > maxUploadBytes) {
          callback(new ApiError(413, "FILE_TOO_LARGE", "The file exceeds the configured upload limit."));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });

    try {
      await pipeline(request, meter, createWriteStream(tempPath, { flags: "wx", mode: 0o600 }));
      const handle = await open(tempPath, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      return { tempPath, sha256: hash.digest("hex"), size };
    } catch (error) {
      await removeTempFile(tempPath);
      throw error;
    }
  }

  async function publishBlob(tempPath: string, sha256: string): Promise<void> {
    const targetDir = path.join(objectDir, sha256.slice(0, 2));
    const targetPath = path.join(targetDir, sha256);
    await mkdir(targetDir, { recursive: true });
    try {
      await link(tempPath, targetPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      await removeTempFile(tempPath);
    }
  }

  function blobPath(sha256: string): string {
    return path.join(objectDir, sha256.slice(0, 2), sha256);
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const requestUrl = new URL(request.url ?? "/", "http://localhost");
    const method = request.method ?? "GET";
    const pathname = requestUrl.pathname;

    if (method === "GET" && pathname === "/healthz") {
      sendJson(response, 200, { status: "ok" });
      return;
    }
    if (!authenticated(request)) {
      sendJson(response, 401, { error: "UNAUTHORIZED", message: "A valid bearer token is required." });
      return;
    }

    if (method === "GET" && pathname === "/v1/manifest") {
      const files = db.prepare("SELECT * FROM entries ORDER BY path_key").all() as Entry[];
      const cursor = (db.prepare("SELECT COALESCE(MAX(seq), 0) AS cursor FROM changes").get() as { cursor: number }).cursor;
      sendJson(response, 200, { cursor, files: files.map(entryDto) });
      return;
    }

    if (method === "GET" && pathname === "/v1/changes") {
      const after = parseCursor(requestUrl.searchParams.get("after"));
      const rows = db
        .prepare("SELECT * FROM changes WHERE seq > ? ORDER BY seq LIMIT ?")
        .all(after, CHANGE_PAGE_SIZE) as Change[];
      const latest = (db.prepare("SELECT COALESCE(MAX(seq), 0) AS cursor FROM changes").get() as { cursor: number }).cursor;
      const nextCursor = rows.length === CHANGE_PAGE_SIZE ? rows[rows.length - 1].seq : latest;
      sendJson(response, 200, {
        changes: rows.map((row) => ({
          sequence: row.seq,
          path: row.path,
          revision: row.revision,
          sha256: row.sha256,
          size: row.size,
          deleted: row.deleted === 1,
          createdAt: row.created_at,
        })),
        cursor: nextCursor,
        hasMore: rows.length === CHANGE_PAGE_SIZE && rows[rows.length - 1].seq < latest,
      });
      return;
    }

    if (method === "GET" && pathname === "/v1/versions") {
      const { key } = validatePath(requestUrl.searchParams.get("path"));
      const entry = currentEntry(key);
      if (!entry) apiError(404, "FILE_NOT_FOUND", "No server history exists for this path.");
      const versions = db
        .prepare("SELECT revision, path, sha256, size, deleted, created_at FROM versions WHERE entry_id = ? ORDER BY revision")
        .all(entry.id) as Version[];
      sendJson(response, 200, {
        path: entry.path,
        versions: versions.map((version) => ({
          revision: version.revision,
          path: version.path,
          sha256: version.sha256,
          size: version.size,
          deleted: version.deleted === 1,
          createdAt: version.created_at,
        })),
      });
      return;
    }

    if (method === "GET" && pathname === "/v1/content") {
      const { key } = validatePath(requestUrl.searchParams.get("path"));
      const entry = currentEntry(key);
      if (!entry) apiError(404, "FILE_NOT_FOUND", "The path has no server version.");
      const revisionText = requestUrl.searchParams.get("revision");
      const selected = revisionText === null
        ? (entry.deleted === 0 ? entry : undefined)
        : getVersion.get(key, parseCursor(revisionText)) as Version | undefined;
      if (!selected || selected.deleted === 1 || !selected.sha256) {
        apiError(404, "VERSION_NOT_FOUND", "The requested file version does not exist or is a tombstone.");
      }
      response.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": selected.size,
        "etag": `"${selected.sha256}"`,
        "x-file-sha256": selected.sha256,
        "x-file-revision": String("revision" in selected ? selected.revision : entry.revision),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      await pipeline(createReadStream(blobPath(selected.sha256)), response);
      return;
    }

    if (method === "PUT" && pathname === "/v1/files") {
      const { path: filePath, key } = validatePath(requestUrl.searchParams.get("path"));
      const expectedRevision = parseRevision(request.headers["x-base-revision"]);
      const initialEntry = currentEntry(key);
      if (initialEntry && initialEntry.path !== filePath) {
        apiError(409, "PATH_CASE_CONFLICT", "Use the rename endpoint to change path casing.");
      }
      requireExpectedRevision(initialEntry, expectedRevision);
      const upload = await storeUpload(request, filePath);
      try {
        await publishBlob(upload.tempPath, upload.sha256);
        const now = new Date().toISOString();
        db.transaction(() => {
          const entry = currentEntry(key);
          requireExpectedRevision(entry, expectedRevision);
          const revision = (entry?.revision ?? 0) + 1;
          const entryId = entry?.id ?? randomUUID();
          if (entry) {
            updateEntry.run(filePath, revision, upload.sha256, upload.size, 0, now, entryId);
          } else {
            insertEntry.run(entryId, key, filePath, revision, upload.sha256, upload.size, 0, now);
          }
          recordVersion(entryId, revision, filePath, upload.sha256, upload.size, false, now);
          return { entryId, revision };
        }).immediate();
        const saved = currentEntry(key);
        sendJson(response, 201, { ...entryDto(saved!), created: !initialEntry });
      } finally {
        await removeTempFile(upload.tempPath);
      }
      return;
    }

    if (method === "DELETE" && pathname === "/v1/files") {
      const { path: filePath, key } = validatePath(requestUrl.searchParams.get("path"));
      const expectedRevision = parseRevision(request.headers["x-base-revision"]);
      const now = new Date().toISOString();
      const deleted = db.transaction(() => {
        const entry = currentEntry(key);
        if (!entry || entry.deleted === 1) {
          apiError(404, "FILE_NOT_FOUND", "Only an existing server file can be deleted.");
        }
        if (entry.path !== filePath) {
          apiError(409, "PATH_CASE_CONFLICT", "The path casing does not match the server path.");
        }
        requireExpectedRevision(entry, expectedRevision);
        const revision = entry.revision + 1;
        updateEntry.run(entry.path, revision, null, 0, 1, now, entry.id);
        recordVersion(entry.id, revision, entry.path, null, 0, true, now);
        return currentEntry(key)!;
      }).immediate();
      sendJson(response, 200, entryDto(deleted));
      return;
    }

    if (method === "POST" && pathname === "/v1/rename") {
      const body = await readJson(request);
      if (typeof body.from !== "string" || typeof body.to !== "string") {
        apiError(400, "INVALID_RENAME", "The from and to paths must be strings.");
      }
      const sourcePath = validatePath(body.from);
      const destinationPath = validatePath(body.to);
      if (sourcePath.path === destinationPath.path) {
        apiError(400, "INVALID_RENAME", "The source and destination paths are identical.");
      }
      if (!Number.isSafeInteger(body.fromBaseRevision) || (body.fromBaseRevision as number) < 1) {
        apiError(400, "INVALID_BASE_REVISION", "fromBaseRevision must be a positive integer.");
      }
      if (!Number.isSafeInteger(body.toBaseRevision) || (body.toBaseRevision as number) < 0) {
        apiError(400, "INVALID_BASE_REVISION", "toBaseRevision must be a non-negative integer.");
      }
      const now = new Date().toISOString();
      const result = db.transaction(() => {
        const source = currentEntry(sourcePath.key);
        if (!source || source.deleted === 1 || source.path !== sourcePath.path) {
          apiError(404, "SOURCE_NOT_FOUND", "The source path is not an active server file.");
        }
        requireExpectedRevision(source, body.fromBaseRevision as number);

        if (sourcePath.key === destinationPath.key) {
          const revision = source.revision + 1;
          updateEntry.run(destinationPath.path, revision, source.sha256, source.size, 0, now, source.id);
          recordVersion(source.id, revision, destinationPath.path, source.sha256, source.size, false, now);
          return { source: currentEntry(destinationPath.key)!, destination: currentEntry(destinationPath.key)! };
        }

        const destination = currentEntry(destinationPath.key);
        requireExpectedRevision(destination, body.toBaseRevision as number);
        if (destination && destination.deleted === 0) {
          apiError(409, "DESTINATION_EXISTS", "The destination already has an active server file.");
        }

        const sourceRevision = source.revision + 1;
        updateEntry.run(source.path, sourceRevision, null, 0, 1, now, source.id);
        recordVersion(source.id, sourceRevision, source.path, null, 0, true, now);

        const destinationRevision = (destination?.revision ?? 0) + 1;
        const destinationId = destination?.id ?? randomUUID();
        if (destination) {
          updateEntry.run(destinationPath.path, destinationRevision, source.sha256, source.size, 0, now, destinationId);
        } else {
          insertEntry.run(
            destinationId,
            destinationPath.key,
            destinationPath.path,
            destinationRevision,
            source.sha256,
            source.size,
            0,
            now,
          );
        }
        recordVersion(destinationId, destinationRevision, destinationPath.path, source.sha256, source.size, false, now);
        return { source: currentEntry(sourcePath.key)!, destination: currentEntry(destinationPath.key)! };
      }).immediate();
      sendJson(response, 200, {
        source: entryDto(result.source),
        destination: entryDto(result.destination),
      });
      return;
    }

    sendJson(response, 404, { error: "NOT_FOUND", message: "The requested endpoint does not exist." });
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (!request.readableEnded && !request.destroyed) request.resume();
      if (error instanceof ApiError) {
        if (!response.headersSent) {
          sendJson(response, error.status, { error: error.code, message: error.message });
        } else {
          response.destroy(error);
        }
        return;
      }
      console.error("Unhandled request error:", error);
      if (!response.headersSent) {
        sendJson(response, 500, { error: "INTERNAL_ERROR", message: "The request could not be completed." });
      } else {
        response.destroy(error instanceof Error ? error : undefined);
      }
    });
  });

  server.on("close", () => db.close());
  return server;
}

async function start(): Promise<void> {
  const token = process.env.SYNC_API_TOKEN;
  if (!token) throw new Error("SYNC_API_TOKEN is required.");
  const server = await createSyncServer({
    dataDir: process.env.SYNC_DATA_DIR ?? "/data",
    token,
    maxUploadBytes: Number(process.env.SYNC_MAX_UPLOAD_BYTES ?? DEFAULT_MAX_UPLOAD_BYTES),
  });
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be a valid TCP port.");
  }
  server.listen(port, "0.0.0.0", () => {
    console.log(`FSync API listening on port ${port}`);
  });
}

if (require.main === module) {
  void start().catch((error: unknown) => {
    console.error("Server startup failed:", error);
    process.exitCode = 1;
  });
}
