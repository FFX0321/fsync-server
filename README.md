# FSync Server

[한국어 안내](#한국어-안내)

Sync one Obsidian vault across your own devices with a self-hosted server. FSync tracks versions, checks downloads and lets you review conflicts before choosing which copy to keep.

Install the FSync plugin separately on each device.

## Interactive setup

Download FSync-Server-install.zip from GitHub Releases. Extract both files (compose.yaml and setup.mjs) together outside your vault. On upgrades replace just these files in the existing directory. The installer downloads a prebuilt image from GHCR. Keep .env and data/ private.

Open a terminal in the folder containing setup.mjs on your Linux server with Node.js 24 and Docker Compose v2. Run:

```sh
node setup.mjs
```

Choose a language and confirm with **y**. Only the FSync API starts. Docker maps 127.0.0.1:1717 to port 3000 in the container. Existing credentials and data are reused. Older FSYNC_DOMAIN values are ignored. No external access is configured.

## Connect Obsidian

1. Back up your vault. Enable the separately distributed FSync community plugin.
2. Paste the entire one-line JSON code into **Settings → FSync → Setup code**. Verify the address. Keep automatic sync off during setup.
3. Select **Test and save**, then **Sync now**. Check the result before enabling automatic sync and saving again.

The setup code contains a reusable token with full vault access. Keep it out of screenshots, logs and shared clipboards. Run `node setup.mjs --show-code` privately while the server is running to see it again. The local code works only on the server computer.

## Operations and privacy

- Rebuild with `node setup.mjs`. Check logs with `docker compose -f compose.yaml logs --tail 50 sync-server`.
- Back up the entire data directory while the service is stopped. Protect `.env` separately. Docker uses UID 10001. Setup leaves nonempty directories with unexpected ownership unchanged.
- One server holds one vault. The server can read notes, attachments and historical versions. There is no end-to-end encryption. Keep the raw API private. If a code leaks, replace SYNC_API_TOKEN with a fresh random token, recreate the service and reconnect every device.
- The default Docker upload limit is 1 GiB. Change SYNC_MAX_UPLOAD_BYTES in `.env` and recreate the service to adjust it.

## API and development

Before the first registry publication, use `node setup.mjs --build` from the full source directory. This requires Docker and builds the image locally. The two-file installer requires a published image.

To publish, put this server directory at the root of its own GitHub repository, including .github/workflows/publish.yml. Push a tag matching the package version (v0.2.0). The workflow tests the server, builds amd64 and arm64 images, pushes to ghcr.io/<owner>/<repository> and attaches a digest-pinned installer to the release. Make the GHCR package public for anonymous downloads. Provide the matching source and GPL license alongside each release.

`GET /healthz` checks availability. All /v1 requests require a bearer token. GET /v1/manifest, /v1/changes?after=0, /v1/content?path=… and /v1/versions?path=… provide metadata and file history. PUT and DELETE /v1/files?path=… require X-Base-Revision (0 for new files). Stale writes return HTTP 409. POST /v1/rename takes from, to, fromBaseRevision and toBaseRevision. Paths are vault-relative, NFC-normalized and compared case-insensitively.

Run `npm ci` and `npm test` in this directory.

## License

Copyright © 2026 F2X0321. [GNU GPL version 3 only](LICENSE). Third-party dependencies retain their respective licenses.

## 한국어 안내

FSync는 본인 기기끼리 하나의 볼트를 동기화합니다. 이미 서버를 사용 중이면 [기기 연결](#기기-연결)부터 진행하세요.

### 서버 설치

GitHub Releases의 FSync-Server-install.zip에서 compose.yaml과 setup.mjs를 같은 폴더에 풉니다. 기존 설치라면 이 두 파일만 교체하고 .env와 data는 보관하세요. 설치할 때 GHCR에서 이미지를 내려받습니다.

최초 공개 전에는 전체 서버 소스에서 `node setup.mjs --build`를 실행하세요. 배포자는 .github 폴더를 포함한 서버 소스를 저장소 최상위에 올리고 v0.2.0 태그를 푸시하세요. 워크플로가 이미지와 설치 ZIP을 게시하면 GHCR 패키지를 Public으로 설정하세요.

Linux 서버에 Node.js 24와 Docker Compose v2가 필요합니다. 압축을 풀고 볼트 밖의 `setup.mjs`가 있는 폴더에서 다음 명령을 실행하세요.

```sh
node setup.mjs
```

1. **2**를 입력해 한국어를 선택합니다.
2. **y**를 입력하세요. Docker에서 FSync 서버만 시작합니다. 주소는 `http://127.0.0.1:1717`입니다. 기존 .env와 data는 유지하며 이전 도메인 설정은 무시합니다. 외부에는 공개하지 않습니다.
3. 출력된 연결 코드는 서버와 같은 컴퓨터에서만 사용하세요.

### 기기 연결

1. 볼트를 백업하고 별도로 배포되는 FSync 플러그인을 설치합니다. 커뮤니티 플러그인에서 FSync를 켭니다. 언어는 Obsidian 설정을 따릅니다.
2. **설정 → FSync**에서 연결 코드 전체를 중괄호까지 붙여 넣습니다. 또는 서버 주소를 먼저 입력하고 API 토큰을 입력합니다. 주소를 바꾸면 토큰 입력란이 초기화됩니다.
3. 주소를 확인하고 자동 동기화를 끈 상태로 **연결 확인 후 저장**을 누릅니다. **지금 동기화** 후 파일을 확인하고 자동 동기화를 켜서 다시 저장하세요. 

### 백업과 문제 해결

- 첫 연결에서 한쪽에만 있는 파일은 복사하고, 같은 경로의 내용이 다르면 보류합니다. **검토**에서 사용할 버전을 고르세요. 한 번에 5개 이상 삭제 예정이면 개별 승인이 필요합니다. 더 적은 수는 자동 반영될 수 있습니다.
- **백업**에서 복원한 파일은 FSync-Recovered에 새 사본으로 저장되며 동기화 대상입니다. 별도 백업도 유지하세요.
- 휴대폰에서는 localhost 대신 서버의 HTTPS 주소를 사용하세요. 로컬 API 확인만으로 외부 연결까지 검증되지는 않습니다.
- 코드가 다시 필요하면 실행 중인 서버에서 `node setup.mjs --show-code`를 사용합니다. 코드는 전체 볼트에 접근 가능한 토큰을 포함합니다. 다른 사람에게 공유하지 마세요.
- 서버는 파일 내용과 이력을 읽을 수 있습니다. 종단간 암호화는 지원하지 않습니다. 서버를 중지하고 data 폴더를 백업하세요. .env도 안전한 곳에 보관하세요.
