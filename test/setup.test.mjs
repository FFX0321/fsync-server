import test from "node:test";
import { spawnSync } from "node:child_process";
import { copyFileSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { wizard, configure, startLocal, verify } from "../setup.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "fsync-test-"));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  return dir;
}
test("two-file installer runs without project imports or a Docker build context", t => {
  const dir = fixture(t);
  for (const name of ["compose.yaml","setup.mjs"]) {
    copyFileSync(new URL("../" + name, import.meta.url), join(dir,name));
  }
  const yaml = readFileSync(join(dir,"compose.yaml"),"utf8");
  assert.match(yaml,/ghcr\.io\//);
  assert.doesNotMatch(yaml,/build:/);
  const run = spawnSync(process.execPath, ["setup.mjs","--wizard"], {
    cwd:dir, input:"2\nn\n", encoding:"utf8", timeout:5000
  });
  assert.equal(run.status,0,run.stderr);
  assert.match(run.stdout,/취소했습니다/);
});
test("local Docker setup ignores legacy domains without overwriting credentials", t => {
  const dir = fixture(t);
  const code = configure(dir);
  assert.equal(code.url, "http://127.0.0.1:1717");
  assert.match(code.token, /^[0-9a-f]{64}$/);
  const file = join(dir, ".env");
  const original = readFileSync(file, "utf8") + "FSYNC_DOMAIN=sync.example.org\n";
  writeFileSync(file, original);
  assert.deepEqual(configure(dir), code);
  assert.equal(readFileSync(file, "utf8"), original);
  const compose = readFileSync(new URL("../compose.yaml", import.meta.url),"utf8");
  assert.match(compose,/127\.0\.0\.1:1717:3000/);
  assert.doesNotMatch(compose,/caddy|:80"|:443"/i);
});
test("invalid existing env is preserved", t => {
  const dir = fixture(t);
  const path = join(dir,".env");
  writeFileSync(path,"SYNC_API_TOKEN=short");
  assert.throws(() => configure(dir));
  assert.equal(readFileSync(path,"utf8"), "SYNC_API_TOKEN=short");
});
test("real loopback API accepts generated token and rejects another", async t => {
  const dir = fixture(t);
  const code = configure(dir);
  const server = await startLocal(dir, code, 0);
  try {
    const url = "http://127.0.0.1:" + server.address().port;
    await verify(url,code.token);
    await assert.rejects(verify(url,"bad"), /authentication/);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

function simulate(inputs, saved) {
  const messages = [];
  return wizard(prompt => {
    messages.push(prompt);
    assert.ok(inputs.length, "unexpected prompt");
    return inputs.shift();
  }, saved, line => messages.push(line)).then(result => ({result, messages}));
}

test("Korean setup asks only for language and confirmation", async () => {
  const {result,messages} = await simulate(["2","네"]);
  assert.deepEqual(result,{ko:true,confirmed:true});
  assert.ok(messages.some(m => m.includes("127.0.0.1:1717")));
});
test("existing settings remain private and cancellation is the default",async () => {
  const {result,messages} = await simulate(["1",""],{SYNC_API_TOKEN:"never-print"});
  assert.equal(result.confirmed,false);
  assert.ok(!messages.join("").includes("never-print"));
});
