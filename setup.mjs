// SPDX-License-Identifier: GPL-3.0-only
// Copyright 2026 F2X0321
import { createInterface } from "node:readline/promises";

export async function wizard(ask, saved, print = console.log) {
  let language;
  do {
    language = (await ask("Language / 언어   [1] English   [2] 한국어   > ")).trim().toLowerCase();
  } while (!["", "1", "2", "ko", "en", "한국어", "english"].includes(language));
  const ko = ["2", "ko", "한국어"].includes(language);
  const t = (en, kr) => ko ? kr : en;
  if (saved) print(t("Reusing your existing token.", "기존 토큰을 그대로 사용합니다."));
  print(t("FSync server · local only", "FSync 서버 · 로컬 전용") + " · http://127.0.0.1:1717");
  const yes = await ask(t("Start with Docker? [y/N] ", "Docker로 시작할까요? [y/N] "));
  const confirmed = ["y","yes","네","예","ㅇ"].includes(yes.trim().toLowerCase());
  if (!confirmed) print(t("Canceled. No changes made.", "취소했습니다. 변경 사항이 없습니다."));
  return {ko, confirmed};
}

export async function promptSetup(saved) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("\nFSync · Setup / 설치\n");
    const lines = rl[Symbol.asyncIterator]();
    return await wizard(async question => {
      process.stdout.write(question);
      const line = await lines.next();
      if (line.done) throw Error("Input closed. Setup canceled. / 입력이 종료되어 설치를 취소했습니다.");
      return line.value;
    }, saved);
  } finally { rl.close(); }
}
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const local = "http://127.0.0.1:1717";
export function configure(dir) {
  const file = resolve(dir, ".env");
  if (!existsSync(file)) {
    writeFileSync(file, "SYNC_API_TOKEN=" + randomBytes(32).toString("hex") +
      "\nSYNC_MAX_UPLOAD_BYTES=1073741824\n",
      {flag:"wx", mode:0o600});
  }
  if (!lstatSync(file).isFile()) throw Error(t("Expected a regular .env file.", ".env 파일 형식을 확인하세요."));
  const env = parseEnv(readFileSync(file, "utf8"));
  if (!/^[A-Za-z0-9._~+/=-]{32,}$/.test(env.SYNC_API_TOKEN ?? "") || env.SYNC_API_TOKEN.startsWith("replace-with-"))
    throw Error(t("Set a unique SYNC_API_TOKEN in .env before continuing. Use at least 32 URL-safe characters.", ".env에 32자 이상의 고유한 SYNC_API_TOKEN을 설정하세요."));
  return {fsync:1, url:local, token:env.SYNC_API_TOKEN};
}

export async function startLocal(dir, code, port = 1717) {
  const { createSyncServer } = await import("./dist/src/server.js");
  const server = await createSyncServer({dataDir:resolve(dir, "local-data"), token:code.token});
  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", () => done(server));
  });
}

export async function verify(url, token) {
  const response = await fetch(url + "/v1/manifest", {headers:{authorization:"Bearer " + token},
    redirect:"error", signal:AbortSignal.timeout(10000)});
  if (!response.ok || !Array.isArray((await response.json()).files)) throw Error(t("Local authentication failed. Check .env and the running server.", "로컬 인증에 실패했습니다. .env와 실행 중인 서버를 확인하세요."));
}

let korean = false;
const t = (en, ko) => korean ? ko : en;

async function main(args) {
  const dir = fileURLToPath(new URL(".", import.meta.url));
  if ((!args.length && process.stdin.isTTY) || (args.length === 1 && args[0] === "--wizard")) {
    const result = await promptSetup(existsSync(resolve(dir, ".env")));
    if (!result.confirmed) return;
    korean = result.ko;
    args = [];
  }
  const show = args.includes("--show-code");
  const native = args.includes("--local");
  const build = args.includes("--build");
  const options = args.filter(a => a !== "--build" && a !== "--show-code" && a !== "--local");
  if (options.length || (build && (native || show))) {
    console.log(t("Usage: node setup.mjs [--wizard | --local | --build] [--show-code]", "사용법: node setup.mjs [--wizard | --local | --build] [--show-code]"));
    if (options[0] !== "--help") process.exitCode = 1;
    return;
  }
  const docker = (...args) => {
    const result = spawnSync("docker", ["compose", ...args], {cwd:dir, stdio:"inherit", env});
    if (result.status !== 0) throw Error(result.error ? t("Install Docker with Compose v2 first.", "Docker와 Compose v2를 먼저 설치하세요.") : t("Compose failed. Check Docker, port availability and the messages above.", "Docker 실행에 실패했습니다. 포트 사용 여부와 위 로그를 확인하세요."));
  };
  const env = {...process.env};
  delete env.SYNC_API_TOKEN;
  delete env.FSYNC_DOMAIN;
  delete env.FSYNC_IMAGE;
  if (!show && !native) docker("version");
  if (show && !existsSync(resolve(dir, ".env"))) throw Error(t("Run setup first.", "먼저 설치를 진행하세요."));
  const code = configure(dir);
  if (native) {
    if (existsSync(resolve(dir, "data"))) throw Error(t("Use a separate directory for local preview.", "로컬 체험은 별도 폴더에서 실행하세요."));
    if (!show) {
      const server = await startLocal(dir, code);
      try { await verify(local, code.token); } catch (error) { server.close(); throw error; }
      console.log(t("Local preview running. Press Ctrl+C to stop.", "로컬 서버가 실행 중입니다. Ctrl+C로 종료하세요."));
    }
  }
  const files = ["-f","compose.yaml"];
  if (!show && !native) {
    if (existsSync(resolve(dir, "local-data"))) throw Error(t("Use a separate directory for Docker. Preview files remain in local-data.", "Docker는 별도 폴더에서 실행하세요. 체험 데이터는 local-data에 남아 있습니다."));
    if (build) {
      if (!existsSync(resolve(dir, "Dockerfile"))) throw Error("--build requires the full server source.");
      env.FSYNC_IMAGE = "fsync-server:local";
      const result = spawnSync("docker", ["build", "-t", env.FSYNC_IMAGE, "."], {cwd:dir,stdio:"inherit",env});
      if (result.status !== 0) throw Error("Docker build failed.");
    } else {
      console.log(t("Downloading FSync Server…", "FSync 서버 이미지를 다운로드합니다…"));
      docker(...files,"pull","sync-server");
    }
    const data = resolve(dir, "data");
    if (!existsSync(data)) mkdirSync(data, {mode:0o700});
    if (!lstatSync(data).isDirectory()) throw Error(t("Expected a data directory.", "data 폴더를 확인하세요."));
    if (process.platform === "linux" && lstatSync(data).uid !== 10001) {
      const { readdirSync } = await import("node:fs");
      if (readdirSync(data).length) throw Error(t("Existing data directory. Check write access for UID 10001. Ownership left unchanged.", "기존 데이터가 있어 소유자를 바꾸지 않았습니다. UID 10001의 쓰기 권한을 확인하세요."));
      docker(...files, "run","--rm","--no-deps","--user","0","--entrypoint","chown","sync-server","10001:10001","/data");
    }
    docker(...files, "up","-d","--pull","never","--no-build","--wait","--wait-timeout","120");
  }
  if (show || !native) await verify(local, code.token);
  console.log(t("Local API verified. Connection address: ", "로컬 API 확인 완료 · 연결 주소 ") + code.url);
  if (show || process.stdout.isTTY) {
    console.log(t("Private setup code (contains your token). Paste only into FSync settings:", "비공개 연결 코드입니다. 토큰이 포함되어 있으니 FSync 설정에만 붙여 넣으세요."));
    console.log(JSON.stringify(code));
    console.log(t("Obsidian → Settings → FSync → Setup code → Test and save → Sync now", "Obsidian → 설정 → FSync → 연결 코드 → 연결 확인 후 저장 → 지금 동기화"));
  } else console.log(t("Run node setup.mjs --show-code in a private terminal.", "다른 사람이 볼 수 없는 터미널에서 node setup.mjs --show-code 를 실행하세요."));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(t("FSync setup failed: ", "FSync 설치 실패 · ") + error.message); process.exitCode = 1; });
}

