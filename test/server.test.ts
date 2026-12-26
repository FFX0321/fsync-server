import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AddressInfo } from "node:net";
import { Server } from "node:http";
import test from "node:test";
import { createSyncServer } from "../src/server";

const TOKEN = "test-token-that-is-long-enough-for-validation-123";

async function withServer(
  run: (baseUrl: string) => Promise<void>,
  maxUploadBytes?: number,
): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "obsidian-sync-test-"));
  let server: Server | undefined;
  try {
    server = await createSyncServer({ dataDir, token: TOKEN, maxUploadBytes });
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    if (server?.listening) {
      await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
    }
    await rm(dataDir, { recursive: true, force: true });
  }
}

function auth(headers: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${TOKEN}`, ...headers };
}

test("requires a bearer token for all data endpoints", async () => {
  await withServer(async (baseUrl) => {
    const health = await fetch(`${baseUrl}/healthz`);
    assert.equal(health.status, 200);

    const manifest = await fetch(`${baseUrl}/v1/manifest`);
    assert.equal(manifest.status, 401);
    assert.equal((await manifest.json()).error, "UNAUTHORIZED");
  });
});

test("stores versions immutably and rejects stale uploads without changing current data", async () => {
  await withServer(async (baseUrl) => {
    const url = `${baseUrl}/v1/files?path=notes%2Fone.md`;
    const first = await fetch(url, {
      method: "PUT",
      headers: auth({ "x-base-revision": "0" }),
      body: "first version",
    });
    assert.equal(first.status, 201);
    assert.equal((await first.json()).revision, 1);

    const second = await fetch(url, {
      method: "PUT",
      headers: auth({ "x-base-revision": "1" }),
      body: "second version",
    });
    assert.equal(second.status, 201);
    assert.equal((await second.json()).revision, 2);

    const stale = await fetch(url, {
      method: "PUT",
      headers: auth({ "x-base-revision": "1" }),
      body: "must not replace either version",
    });
    assert.equal(stale.status, 409);

    const current = await fetch(`${baseUrl}/v1/content?path=notes%2Fone.md`, {
      headers: auth(),
    });
    assert.equal(await current.text(), "second version");
    const previous = await fetch(`${baseUrl}/v1/content?path=notes%2Fone.md&revision=1`, {
      headers: auth(),
    });
    assert.equal(await previous.text(), "first version");
  });
});

test("deletion creates a tombstone and retains the previous content", async () => {
  await withServer(async (baseUrl) => {
    const url = `${baseUrl}/v1/files?path=notes%2Fgone.md`;
    const upload = await fetch(url, {
      method: "PUT",
      headers: auth({ "x-base-revision": "0" }),
      body: "recoverable",
    });
    assert.equal(upload.status, 201);

    const deletion = await fetch(url, {
      method: "DELETE",
      headers: auth({ "x-base-revision": "1" }),
    });
    assert.equal(deletion.status, 200);
    assert.equal((await deletion.json()).deleted, true);

    const current = await fetch(`${baseUrl}/v1/content?path=notes%2Fgone.md`, {
      headers: auth(),
    });
    assert.equal(current.status, 404);
    const previous = await fetch(`${baseUrl}/v1/content?path=notes%2Fgone.md&revision=1`, {
      headers: auth(),
    });
    assert.equal(await previous.text(), "recoverable");

    const manifest = await fetch(`${baseUrl}/v1/manifest`, { headers: auth() });
    const body = await manifest.json();
    assert.equal(body.files[0].deleted, true);
  });
});

test("explicit recreation appends a revision without deleting tombstone history", async () => {
  await withServer(async (baseUrl) => {
    const url = `${baseUrl}/v1/files?path=notes%2Freused.md`;
    const first = await fetch(url, {
      method: "PUT",
      headers: auth({ "x-base-revision": "0" }),
      body: "before deletion",
    });
    assert.equal(first.status, 201);

    const deletion = await fetch(url, {
      method: "DELETE",
      headers: auth({ "x-base-revision": "1" }),
    });
    assert.equal(deletion.status, 200);

    const recreation = await fetch(url, {
      method: "PUT",
      headers: auth({ "x-base-revision": "2" }),
      body: "new note",
    });
    assert.equal(recreation.status, 201);
    assert.equal((await recreation.json()).revision, 3);

    const previous = await fetch(`${baseUrl}/v1/content?path=notes%2Freused.md&revision=1`, {
      headers: auth(),
    });
    assert.equal(await previous.text(), "before deletion");
    const current = await fetch(`${baseUrl}/v1/content?path=notes%2Freused.md`, {
      headers: auth(),
    });
    assert.equal(await current.text(), "new note");

    const history = await fetch(`${baseUrl}/v1/versions?path=notes%2Freused.md`, {
      headers: auth(),
    });
    const versions = (await history.json()).versions;
    assert.deepEqual(versions.map((version: { revision: number; deleted: boolean }) => ({
      revision: version.revision,
      deleted: version.deleted,
    })), [
      { revision: 1, deleted: false },
      { revision: 2, deleted: true },
      { revision: 3, deleted: false },
    ]);

    const stale = await fetch(url, {
      method: "PUT",
      headers: auth({ "x-base-revision": "2" }),
      body: "stale replacement",
    });
    assert.equal(stale.status, 409);
  });
});

test("renames atomically, preserves the source tombstone, and supports case-only moves", async () => {
  await withServer(async (baseUrl) => {
    const upload = await fetch(`${baseUrl}/v1/files?path=folder%2Fold.md`, {
      method: "PUT",
      headers: auth({ "x-base-revision": "0" }),
      body: "move me",
    });
    assert.equal(upload.status, 201);

    const rename = await fetch(`${baseUrl}/v1/rename`, {
      method: "POST",
      headers: auth({ "content-type": "application/json" }),
      body: JSON.stringify({ from: "folder/old.md", to: "folder/new.md", fromBaseRevision: 1, toBaseRevision: 0 }),
    });
    assert.equal(rename.status, 200);
    const renamed = await rename.json();
    assert.equal(renamed.source.deleted, true);
    assert.equal(renamed.destination.path, "folder/new.md");

    const content = await fetch(`${baseUrl}/v1/content?path=folder%2Fnew.md`, { headers: auth() });
    assert.equal(await content.text(), "move me");

    const caseRename = await fetch(`${baseUrl}/v1/rename`, {
      method: "POST",
      headers: auth({ "content-type": "application/json" }),
      body: JSON.stringify({ from: "folder/new.md", to: "folder/NEW.md", fromBaseRevision: 1, toBaseRevision: 0 }),
    });
    assert.equal(caseRename.status, 200);
    assert.equal((await caseRename.json()).destination.path, "folder/NEW.md");
  });
});

test("does not change either path when a rename target revision is stale", async () => {
  await withServer(async (baseUrl) => {
    for (const [filePath, content] of [["source.md", "source"], ["target.md", "target"]]) {
      const upload = await fetch(`${baseUrl}/v1/files?path=${filePath}`, {
        method: "PUT",
        headers: auth({ "x-base-revision": "0" }),
        body: content,
      });
      assert.equal(upload.status, 201);
    }

    const rename = await fetch(`${baseUrl}/v1/rename`, {
      method: "POST",
      headers: auth({ "content-type": "application/json" }),
      body: JSON.stringify({
        from: "source.md",
        to: "target.md",
        fromBaseRevision: 1,
        toBaseRevision: 0,
      }),
    });
    assert.equal(rename.status, 409);

    for (const [filePath, expected] of [["source.md", "source"], ["target.md", "target"]]) {
      const content = await fetch(`${baseUrl}/v1/content?path=${filePath}`, { headers: auth() });
      assert.equal(await content.text(), expected);
    }
  });
});

test("rejects excluded and non-portable paths and enforces the upload limit", async () => {
  await withServer(async (baseUrl) => {
    const excluded = await fetch(`${baseUrl}/v1/files?path=.obsidian%2Fapp.json`, {
      method: "PUT",
      headers: auth({ "x-base-revision": "0" }),
      body: "{}",
    });
    assert.equal(excluded.status, 400);

    const nonPortable = await fetch(`${baseUrl}/v1/files?path=CON.txt`, {
      method: "PUT",
      headers: auth({ "x-base-revision": "0" }),
      body: "reserved",
    });
    assert.equal(nonPortable.status, 400);
  }, 4);

  await withServer(async (baseUrl) => {
    const tooLarge = await fetch(`${baseUrl}/v1/files?path=large.bin`, {
      method: "PUT",
      headers: auth({ "x-base-revision": "0" }),
      body: "12345",
    });
    assert.equal(tooLarge.status, 413);

    const manifest = await fetch(`${baseUrl}/v1/manifest`, { headers: auth() });
    assert.deepEqual((await manifest.json()).files, []);
  }, 4);
});
