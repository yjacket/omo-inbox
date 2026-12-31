# omo-inbox

[English](README.md) | 한국어

omo 에이전트 세션이 나에게 바라는 모든 것을 휴대폰 Inbox 하나로 모읍니다. 세션 하나가 대화 하나입니다. 질문, 권한 요청, 끝난 턴, 막힌 goal, 시각 보드가 짧은 한국어 요약으로 들어오고, PC나 휴대폰에서 답하면 그 답이 물어본 세션으로 돌아갑니다. Node 24, 순수 ESM, npm 의존성 없음, 빌드 없음.

## 하는 일
루트 대화형 세션(`ctx.mode === "tui"`)마다 대화가 하나 생깁니다. print, json, rpc 실행과 하위 세션은 아무것도 모으지 않습니다. 대화에 들어오는 것:

| 종류 | 어디서 오나 | 할 수 있는 것 |
| --- | --- | --- |
| `question` | 질문 도구(`ask-user:asked`) | 선택지 고르기, 직접 쓰기, 의견 |
| `permission` | `Permission required:` 대화 상자 | 한 번 허용, 거부, 의견 달아 거부 |
| `turn` | 끝나고 내 답을 기다리는 턴 | 답장, 또는 계속해 / 승인 / 진행 / 멈춰; 또는 다음 행동(다음 행동 참고) |
| `blocked` | 막힘으로 표시된 goal | 답장; 또는 다음 행동 |
| `done` | 완료로 표시된 goal | 답장; 또는 다음 행동 |
| `progress` | 작업 구간(에피소드, 수집 참고)이 열린 동안 글이 있는 어시스턴트 메시지마다 | 읽기. 메시지마다 회색 한 줄, 푸시하지 않고 안 읽음으로 세지 않음 |
| `board` | 이 inbox의 시각 보드(아래 기획안 흐름) | 열기 |
| `notice` | 다른 확장의 `inbox:notice` 나 `inbox notify` | 읽기, 열기 |

- 에이전트 실행이 시작되거나 터미널에 입력하면 대화가 넘어갑니다. 열린 `turn`, `blocked`, `done`, `progress`, `board` 항목은 `superseded`(`다음 작업으로 넘어감`)로 닫힙니다. 질문과 권한 요청은 답하거나 시간이 지나거나 취소될 때만 닫힙니다. 진행 줄은 상태와 상관없이 대화에 남습니다.
- 요청 하나가 에피소드 하나입니다. 어시스턴트 메시지마다 회색 한 줄이 생기고, 일이 정말 멈출 때 마지막 메시지(`turn`, `blocked`, `done`) 하나가 옵니다. 백그라운드 작업이나 보드를 기다리는 동안은 내 차례가 아니라 한 줄입니다. trial 모드에는 조용한 `board` 항목이 없고, 세션이 기다리는 desk 보드는 가장 최근 줄에 나옵니다.
- omo를 종료하거나 다른 세션으로 바꾸면(`/reload` 는 제외) 그 대화의 열린 항목이 모두 `session-closed`(`세션 닫힘`)로 닫힙니다. 대화는 끝남으로 가고 🙋, 푸시, 캐시 알림에서 빠집니다. 그 대화에 보낸 답장은 우편함에 남았다가 그 세션을 다시 열 때 전달됩니다.
- 열린 질문에 폰으로 답하면 기다리는 질문 도구에 바로 들어갑니다. 터미널에서 먼저 답했다면 폰 답은 버리고 터미널 답을 보여 줍니다. 더는 기다리지 않는 질문에는 폰 답을 후속 메시지 하나로 보냅니다.
- 항목마다 세션을 지켜보지 않은 사람을 위한 요약이 붙습니다. 제목, 세션이 하던 일, 묻는 것, 원문에 있을 때만 권장안, 답이 없으면 어떻게 되는지(요약 참고).
- 시각 보드는 omo-desk와 똑같습니다. `inbox submit <boardDir>` 는 보드 폴더를 검사해 영구 기록으로 남기고 URL을 출력합니다. 기획안 페이지에서 그림에 표시하고, 질문에 답하고, 의견을 쓰고, 수정안을 요청(`재요청`)하거나 승인(`승인`)합니다. 세션은 `inbox reply`, `inbox revise`, `inbox close` 로 답합니다.
- 보드라는 개념은 사용자에게 **Review** 로 보입니다. Inbox 버튼, Review 목록, 종류 칩, 링크 줄, 기다림 라벨, 오류 문구, 푸시가 모두 Review라고 씁니다. 식별자 이름은 그대로입니다(`board.json`, `visual-board`, `/p/<id>`, `/boards`, `/api/proposals`, CLI 명령, 항목 종류 `board`).
- 누구 차례인가. 열린 needs-you 항목이 있고 세션이 살아 있으면 대화는 내 차례입니다. 세션이 꺼져 있으면 아직 묻는 것이 있을 때만 회색 `세션 꺼짐` 칩을 달고 내 차례에 남습니다. 묻는 것은 열린 question, permission, blocked, notice, board 항목, 요약의 `ask` 가 비어 있지 않거나 모델 요약의 제목이나 본문이 아직 묻거나 내가 할 일을 말하는 turn이나 done 항목(`ask` 가 할 일을 담기 전의 요약), 모델 요약이 없고 마지막 원문이 물음이나 할 일로 끝나는 turn이나 done 항목, 멈춘 에피소드의 마지막 메시지입니다. 그 밖에는 끝남으로 갑니다. 항목은 열린 채로 남으니, 세션이 다시 붙으면 대화는 저절로 내 차례로 돌아옵니다.
- 다음 행동. 마지막 메시지(`turn`, `blocked`, `done`)마다 남은 일을 판정합니다: `done`(남은 일 없음), `plan`(실행할 계획이 기다림), `ship`(커밋이나 푸시가 안 된 작업, 또는 마무리), `ask`(나에게 물음), `blocked`, `stalled`. 대화 페이지는 이것을 버튼으로 보여 줍니다: `세션 닫기`, `새 세션에서 실행`, `커밋·푸시`, `푸시`, 모델 제안 최대 2개, 다른 확장이 등록한 행동. 다음 행동 절 참고.
- Tailscale에서는 같은 페이지가 `https://<machine>.<tailnet>.ts.net:4388` 로 제공됩니다.

## 설치
```powershell
omo install git:github.com/yjacket/omo-inbox
```

이것이 기본 설치입니다. Node 24 이상이 필요합니다.

첫 omo 세션이 1분쯤 안에 스스로 설치합니다. 확장이 잠금(`<home>/setup.lock`) 아래 백그라운드에서 `inbox install --from-package` 를 실행합니다. 설치는 clone을 `<home>/app` 으로 복사하고, `<home>/app/source.json`(channel `package`, source, sha, version), 실행기, Run 자동 시작 값, 스킬 사본, 규칙, tailscale 4388 serve 핸들러(443 보호 장치 포함)를 쓴 뒤 서버를 시작합니다. 세션이 몇 개 시작하든 설치는 하나만 돕니다. 실패한 설치는 10분 뒤 다시 시도합니다. 상태는 `<home>/setup-state.json` 에 있고, 실행마다 `<home>/logs/install.log` 에 한 줄을 남깁니다.

git으로 설치한 확장은 `omo update --extensions` 로 한꺼번에 업데이트합니다(이것만: `omo update --extension git:github.com/yjacket/omo-inbox`). 1분쯤 안에 다음 세션 주기가 앱을 바꾸고 서버를 다시 시작하며, 쉬고 있는 세션은 새 확장으로 reload 합니다.

제거는 두 단계입니다. 먼저 `/inbox uninstall`: 서버, 자동 시작, 실행기, 앱, 스킬, 규칙, 4388 핸들러를 지우고, `<home>/data` 는 남기며, 패키지가 움직이지 않도록 `<home>/disabled` 를 씁니다. 이 파일이 있는 동안 세션은 상태줄을 띄우지 않고, 설치나 서버 시작도 하지 않습니다. 그다음 `omo remove git:github.com/yjacket/omo-inbox`. `/inbox install` 은 꺼진 패키지를 다시 켭니다. `/inbox uninstall` 없이 패키지를 지우면 서버가 clone이 사라진 것을 알아채고 20분 뒤 스스로 제거합니다(`INBOX_ORPHAN_GRACE_MS`).

이전. 예전에 `install.ps1` 이나 `inbox install` 로 한 설치는 패키지가 넘겨받습니다. 예전 `<agentDir>/extensions/omo-inbox.ts` 사본이 있는 동안 패키지 확장은 설치만 실행합니다. 설치가 예전 사본을 지우면 세션이 reload 합니다.

개발자 설치는 개발 확인용입니다. checkout 에서 `inbox install`(또는 `install.ps1`)도 그대로 되며 `source.json` 에 channel `checkout` 을 기록합니다. 패키지는 이것을 덮어쓰지 않습니다. 패키지로 넘기려면 `inbox uninstall` 을 실행하고, 확인이 끝나면 git 설치로 돌아갑니다.

Windows PowerShell 한 줄로 checkout 없이 GitHub `main` 에서 개발자 설치를 합니다. 로그인은 필요 없고, `GITHUB_TOKEN` 이나 `gh auth token` 이 있으면 그 토큰만 씁니다:

```powershell
irm https://raw.githubusercontent.com/yjacket/omo-inbox/main/install.ps1 | iex
```

이렇게 파이프로 실행하면 `install.ps1` 은 `main` 을 임시 폴더에 받아 아래와 같은 `inbox install` 을 실행한 뒤 폴더를 지웁니다. Node가 24보다 낮으면 한 줄로 알리고 멈춥니다. 아래 옵션은 checkout 에서 실행할 때만 쓸 수 있습니다.

checkout 에서:

```powershell
.\install.ps1                 # = node bin\inbox.mjs install
.\install.ps1 --no-tailscale  # tailscale serve 생략
.\install.ps1 --no-autostart  # HKCU Run 값 생략
```

설치는 현재 폴더가 아니라 CLI가 들어 있는 체크아웃에서 복사합니다. 설치 사본(`<home>/app`)에서 실행하면 아무것도 멈추기 전에 거부합니다.

단계는 순서대로 실행되며 각각 `written | unchanged | skipped | failed:<reason>` 를 보고합니다.

| # | 단계 | 동작 |
| --- | --- | --- |
| 0 | `stop` | `/api/health` 가 omo-inbox로 응답하면(본문의 이름이 `omo-inbox`) `/api/shutdown` 을 보내고 health가 실패하고 포트가 빌 때까지 기다림(최대 30초. 끄는 서버는 할 일이 끝날 때까지 포트를 쥠). health 확인과 종료 요청은 각각 2초나 제한 시각 중 먼저 오는 때에 포기함. 제한 시각이 지나면 확인을 새로 시작하지 않고, 그 뒤에 온 응답은 세지 않음. 다른 프로그램이 쥔 포트(omo-inbox의 health 응답도, omo-inbox의 503 `starting`/`closing` 도 아닌 HTTP 응답. 다른 이름을 대는 200도 포함)는 건드리지 않음: `stop: skipped`. 포트는 연결을 받는데 health에 아직 답하지 않는 서버(바쁘거나 아직 스레드를 읽는 중)는 먼저 기다림: 답하거나 포트가 빌 때까지 최대 180초. 끝까지 포트를 쥔 채 답이 없으면 `failed:port <port> is held but does not answer` 이고 다른 것은 건드리지 않음. 여기서나 `failed:server did not stop` 에서 멈춘 패키지 설치는 `source.json` 을 그대로 두므로 다음 설치가 설치함. |
| 1 | `app` | `<home>/app` 을 `<home>/app.prev` 로 옮기고(옮기지 못하면 지움) 새 `<home>/app` 에 `bin src web extension skill rules org-skills package.json` 을 복사. |
| 2 | `launcher` | `<home>/launch-hidden.vbs` 작성. node를 `--max-semi-space-size=1 --max-old-space-size=1024 --report-exclude-env --report-exclude-network` 로 `<home>\app\src\server.mjs` 에 대해 숨김 실행. |
| 3 | `autostart` | `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 값 `omo-inbox` = `wscript.exe "<home>\launch-hidden.vbs"`. |
| 4 | `extension` | `<agentDir>/extensions/omo-inbox.ts` 로 복사. 패키지 설치는 대신 그 예전 사본을 지움(`legacy removed\|absent`). |
| 4b | `mode` | `trial` 또는 `primary` 를 고르고(모드 참고) `mode: <mode>` 출력. |
| 5 | `skill` | `~/.agents/skills/visual-board/` 와 `~/.claude/skills/visual-board/` 를 `<app>/skill/` 로 교체. trial이면 건너뜀. |
| 6 | `rule` | `rules/visual-board.md` 를 `~/.claude/rules/visual-board.md` 로 복사. trial이면 건너뜀. |
| 7 | `config` | `tailscale status --json` 에서 `publicBase`, `pcTailnetIps`, `owner` 를 읽음. tailscale이 없거나 Running이 아니면 `null`, `[]`, `null`. |
| 8 | `tailscale` | 443 보호 장치와 함께 4388 serve 핸들러 추가(Tailnet 참고). |
| 9 | `server` | `launchServer()` 로 시작하고 띄운 프로세스가 살아 있는 동안 `/api/health` 를 기다림(최대 180초. 서버는 listen 전에 스레드를 모두 읽음). 다른 실행기가 이미 시작 중인 서버는 대신 기다림: `server-bound.json` 이나 시작 잠금이 가리키는 pid를 따라가고(다른 실행기는 잠금을 자기 서버에 넘기고 끝남), 시작 중인 서버가 더 없으면 직접 서버를 시작함. `started:<pid>` 는 그 서버를 가리킴. `started:<pid>` 이면 `app.prev` 를 지움. 설치가 띄운 서버가 먼저 끝나면 `failed:exited (<server.log에 새로 남은 마지막 줄>)` 이고, `app.prev` 가 있으면 그 사본을 되돌려 같은 방법으로 시작함(`; previous app restored, started:<pid>`). 패키지 설치는 이때 `source.json` 을 그대로 두어 새 sha를 다시 시도함. 끝까지 응답이 없으면 `failed:health timeout after 180 s (pid <pid> still starting)`. |

패키지 설치가 `<home>/app` 에 같은 sha가 이미 있으면 아무것도 하지 않고 `app: current` 를 출력합니다. 서버가 꺼져 있으면 확장이 시작합니다.

마지막 줄은 `열린 omo 세션에서 /reload 하면 확장이 반영됩니다.` 입니다.

`<home>` 은 `OMO_INBOX_HOME` 또는 `~/.omo-inbox`. `<agentDir>` 은 `INBOX_AGENT_DIR`, `OMO_CODING_AGENT_DIR`, `SENPI_CODING_AGENT_DIR`, `PI_CODING_AGENT_DIR` 또는 `~/.omo/agent`.

`inbox uninstall` 은 서버를 끄고(health에 답하지 않으면서 포트를 쥔 서버, 예를 들어 꺼지는 중인 서버도 포트가 빌 때까지 최대 30초 기다림. 제때 꺼지지 않으면 `server: failed:server did not stop` 이고 아무것도 지우지 않음. 다른 프로그램이 쥔 포트는 `server: not-running` 으로 보고 종료 요청을 보내지 않음), Run 값을 지우고, 확장, 스킬 폴더 두 개, 규칙을 지우고, 같은 보호 장치로 4388 핸들러를 끄고, `<home>/app`, 실행기, `config.json`, `server.json`, `server-bound.json`, `server-start.lock` 을 지웁니다. `<home>/data` 는 남기고 `data kept: <path>` 를 출력합니다. 지운 앱이 패키지 설치였으면 `<home>/disabled` 도 씁니다.

테스트와 격리 환경용 덮어쓰기: `INBOX_USER_HOME`(사용자 home, 기본 `os.homedir()`), `INBOX_RUN_VALUE`(Run 값 이름, 기본 `omo-inbox`), `INBOX_NO_TAILSCALE=1`(install, uninstall, doctor가 tailscale 호출을 모두 건너뜀), `INBOX_AGENT_DIR`(`<agentDir>` 로 가장 먼저 확인), `INBOX_ORPHAN_GRACE_MS`(주인 없는 서버의 자동 제거 지연, 기본 20분).

`inbox uninstall` 과 `/inbox uninstall` 은 omo-desk를 건드리지 않습니다.

`inbox doctor` 는 health, Run 값, 실행기, 앱 사본과 같은 확장(패키지 설치면 clone의 `extension/omo-inbox.ts` 가 앱 사본과 같고 예전 `<agentDir>/extensions/omo-inbox.ts` 가 없어야 함), 스킬과 규칙 존재, 4388 핸들러 존재, AllowFunnel에 4388 키 없음, 현재 443 Web 항목과 AllowFunnel이 `config.baseline443` 과 같은지 확인합니다. `<check>: ok|fail <detail>` 을 출력하고 모두 ok일 때만 0으로 끝납니다.

### 모드, 넘겨받기, 돌려주기

`config.json` 에 `"mode": "trial" | "primary"` 가 있습니다. `inbox mode` 가 출력합니다.

- 설치는 동작 중인 omo-desk가 없으면(`<deskHome>/app/bin/desk.mjs` 가 없거나 `<deskHome>/disabled` 가 있으면) `primary`, 있으면 `trial` 을 고릅니다. `<deskHome>` 은 `INBOX_DESK_HOME` 또는 `~/.omo-desk`.
- trial은 omo-desk 옆에서 돕니다. 설치는 `skill: skipped (trial)`, `rule: skipped (trial)` 을 출력하고 둘 다 쓰지 않으므로 에이전트는 보드에 계속 desk를 씁니다. desk가 보드를 붙잡고 있는 동안 끝난 턴은 조용한 `board` 항목이 됩니다. desk가 이미 푸시하기 때문입니다.
- primary는 스킬과 규칙을 씁니다. `inbox doctor` 는 primary에서만 이 둘과 `<home>/takeover.json`(또는 desk 미설치)을 확인합니다.

`inbox takeover` 는 desk에서 inbox로 넘겨받습니다. trial 모드이고 desk가 동작 중이어야 하며, 아니면 `takeover: skipped (<reason>)` 를 출력합니다. 단계마다 `<step>: <result>` 한 줄:

1. 시각과 desk의 `source.json` 을 담아 `<home>/takeover.json` 을 씁니다.
2. `<home>/data/proposals/` 에 없는 desk 기획안과 desk 우편함 파일을 `<home>/mailbox/` 로 복사합니다(`import: <n> proposals, <m> mailbox files`). 옮기지 않으므로 desk 데이터는 그대로 남습니다.
3. `desk uninstall` 을 실행합니다. 실패하면 `takeover: failed (desk uninstall)` 로 멈추고, 복사한 것은 해가 없습니다.
4. `<deskHome>/disabled` 와, inbox CLI를 실행하는 shim `<deskHome>/app/bin/desk.mjs`(표시 `SHIM.json` `{by: "omo-inbox"}`)를 씁니다. 그래서 예전 `desk` 명령도 계속 됩니다.
5. 모드를 primary로 바꾸고 스킬과 규칙을 설치합니다.

`inbox handback` 은 이것을 되돌립니다. `takeover.json` 과 primary 모드가 필요합니다. `SHIM.json` 이 omo-inbox를 가리킬 때만 `<deskHome>/app` 을 지우고, 스킬과 규칙은 inbox 사본과 바이트까지 같을 때만 지우며(아니면 `kept (modified)`), `<deskHome>/disabled` 를 지우고, 기록된 출처로 desk를 다시 설치하고(패키지: `install --from-package`, checkout: `install`, 모름: `desk: manual (/desk install)`), 모드를 trial로 바꾸고 `takeover.json` 을 `takeover-<epochMs>.json` 으로 이름을 바꿉니다. inbox가 primary일 때 만든 보드는 inbox에 남고 되돌려 복사하지 않습니다.

## 사용법 (CLI 표)
`inbox` 는 PATH에 없습니다. 에이전트는 `node "<home>/app/bin/inbox.mjs" <command>` 로 실행하며, 서버와 CLI는 안내문에 이 접두어를 그대로 넣습니다. `--json` 은 사람용 줄 대신 응답 JSON을 그대로 출력합니다.

| 명령 | 출력 | 종료 코드 |
| --- | --- | --- |
| `submit <boardDir> [--title t] [--note n] [--new] [--session id] [--session-file path]` | `id: <id>`, `url: <url>`, `owner: <id>` 또는 `owner: none` (서버가 `existing` 을 주면 `note: already submitted` 추가) | 0; 1 사용법 오류; 2 잘못된 보드(오류는 stderr); 3 서버 연결 불가; 8 내용이 다른 열린 기획안 중복 |
| `revise <id> <boardDir> [--note n] [--default text --kind k] [--session id] [--session-file path]` | `id: <id>` `rev: <n>` `url: <url>` `owner: <id>` 또는 `owner: none` | 0; 1; 2; 3; 4 없음; 5 닫힘 |
| `reply <id> <text...>` (또는 `--file <path>`, `-` = stdin) `[--session id] [--session-file path]` | `ok <id> <status>` | 0; 1; 3; 4; 5 |
| `close <id> <summary...> [--session id] [--session-file path]` | `ok <id> closed`, 이어서 마지막 의견이 승인이면 `record: VISUAL-APPROVED <YYYY-MM-DD> <id> <url>`, 아니면 `record: VISUAL-CLOSED <YYYY-MM-DD> <id> <url>` | 0; 1; 3; 4; 5 |
| `show <id>` | `<title> (<id>) <status> <rev>안`, `url: <url>`, 이벤트마다 한 블록 (보고 보드는 `<status> 갱신 <n> report` 로 읽고, `feedback` 블록은 `ack` 로 읽습니다) | 0; 3; 4 |
| `list [--product p] [--feature f] [--status s]` | 항목마다 `<id>\t<status>\t<product.name>\t<branch>\t<title>` | 0; 3 |
| `pending [--session id] [--session-file path]` | 대기 알림 문구 또는 `none` | 0; 1; 3 |
| `wait <id> [--timeout sec]` | `WAITING <id>`, 이어서 `FEEDBACK <id> <seq>` + 의견 메시지, 또는 `CLOSED <id>` | 0; 4; 6 시간 초과 |
| `server status\|start\|stop\|restart` | `running pid=<pid> port=<port> version=<v>` 또는 `stopped` | 0; 7 꺼짐(status) |
| `notify --producer p --key k --title t [--body b] [--urgency now\|soon\|fyi] [--session id] [--expires iso]` | `ok <itemId>` | 0; 1 사용법 오류; 2 잘못된 공지(각 상세를 stderr에); 3 서버에 닿지 않음 |
| `threads [--status s]` | 대화마다 `<status>\t<title>\t<product>\t<branch>\t<headline>` | 0; 3 |
| `brief` | 브리핑 문장(브리핑 참고) | 0; 3 |
| `defer <text...> [--session id] [--session-file path]` | `ok <deferId>` | 0; 1 사용법 오류(글 없음, 300자 넘음, 세션 없음); 3 |
| `undefer <deferId>` | `ok <deferId> done` | 0; 1; 3; 4 없음 |
| `mode` | `trial` 또는 `primary` | 0 |
| `takeover` | `<step>: <result>` 줄(모드 참고) | 0 전환함; 1 건너뜀 또는 실패 |
| `handback` | `<step>: <result>` 줄 | 0 전환함; 1 건너뜀 또는 실패 |
| `install [--from-package] [--no-tailscale] [--no-autostart]`, `uninstall`, `doctor` | `<step>: <result>` 줄 | 0 성공; 1 하나라도 실패 |
| `org init --chief <id>:<name> [--org <id>:<name>:<headId>:<headName> ...] [--model <id>] [--thinking <level>] [--confidential] [--paused]` | `ok <home>`; `--org`가 없으면 홈에는 총괄만 있음 | 0; 1 거부(코드는 stderr); 2 사용법 오류 |
| `org owner observe [--json]` | `ok <sessions> sessions <ownerMessages> messages <projects> projects <n> sources <m> unavailable`; `--json`이면 요약. 이 프로세스에서 돌고 서버를 부르지 않음. 팀 홈의 `office/owner/sources.json`과 자기 환경의 `SCREENPIPE_API_KEY`도 읽음 | 0; 1 |
| `org owner learn --file <items.json>` | `ok <added> added` 또는 `ok unchanged`(파일의 `preferences`, `corrections`로 `owner.learn`; 총괄만) | 0; 1; 2 |
| `org owner forget --list <preferences\|corrections> --text <text>` | `ok` | 0; 1; 2 |
| `org week place --file <plan.json>` | `ok <week> <placements> placements <minutes> minutes`; 거부되면 `<code> <index>` | 0; 1; 2 |
| `org inquiry answer <docketId> --file <file>` | `ok <docketId>`; 거부되면 그 코드 | 0; 1; 2 |
| `org inquiry progress <docketId> --text <line>` | `ok <docketId> <n>`; 거부되면 그 코드 | 0; 1; 2 |
| `org survey report --file <report.json>` | `ok <surveyId>` | 0; 1; 2 |
| `org consultant hire --name <name> [--mission <text>]` | `ok <personaId>` | 0; 1; 2 |
| `org plan propose --file <plan.json>` | `ok <proposalId> <revision>`; 거절되면 규칙을 어긴 조직안의 위치와 함께 `<code> <path>`(`teams[0].roles[1]`) | 0; 1; 2 |
| `org team add --name <name> --head <name> [--id <id>] [--budget <usd>]` | `ok <orgId> <headId>` | 0; 1; 2 |
| `org team rename <orgId> <name>` | `ok <orgId>` | 0; 1; 2 |
| `org team remove <orgId>` | `ok <orgId>`; `busy`면 `org fire`처럼 작업, 페르소나, 제안, 세션 ID를 출력 | 0; 1; 2 |
| `org startup resume` | `ok <epoch>` | 0; 1; 2 |
| `org status [--json]` | 시작 흐름 중에는 첫 줄 `startup\t<stage>\t<held 또는 ->\tround <n>`; 이어서 팀과 페르소나마다 한 줄: id, 상태, 열린 작업, 그리고 USD 기준 사용액/한도와 수준(`ok`, `warn`, `stop`) | 0; 1; 2 |
| `org rename <id> <name>` | `ok <id>` | 0; 1; 2 |
| `org hire --org <orgId> --name <name> --job <한 줄> [--model <id>] [--thinking <level>] [--budget <주간 USD>] [--preset <id>]` | `ok <personaId>` | 0; 1; 2 |
| `org fire <personaId>` | `ok <personaId>`(담당자 또는 컨설턴트); `busy`에는 남은 일과 세션 id도 표시 | 0; 1; 2 |
| `org order show <workId>`, `org order ack <workId>` | JSON 지시서(`--json` 없이도), 또는 `ok` | 0; 1; 2 |
| `org order progress <workId> --text <text> [--next-check <ISO time>]`, `org order coord <workId> --need --reason`, `org order report <workId> --file <report.json>` | `ok <workId> <state>` | 0; 1; 2 |
| `org docket show <id>`, `org docket done <id> [--note <text>] [--ask <question>]` | JSON 도켓(`--json` 없이도), 또는 `ok`; 메모는 도켓의 결과로 저장. 리더은 미배정 라우팅에서 `--ask`로 주인에게 물을 수 있습니다 | 0; 1; 2 |
| `org assign <workId> --to <personaId> [--goal <goalId>]`, `org split <workId> --file <children.json>`(파일에는 자식 배열), `org check <workId> --accept` or `--rework <gap>` | `ok <workId> <state>` | 0; 1; 2 |
| `org demand <id> --to <headId> --defect --want` | `ok` | 0; 1; 2 |
| `org decide <proposalId> --choice <value> --reason <text>` or `--to-owner` | `ok` (총괄의 대리 답은 `proposal.answer`, `--to-owner`는 `proposal.escalate`) | 0; 1; 2 |
| `org propose-revise <proposalId> --form --file`(파일에는 문구 `{question?, text?, speakable?}`를 넣습니다. 선택지나 대상을 바꾸려 하면 `bad_revision`) | `ok <proposalId> <n>` | 0; 1; 2 |
| `org goal set --org --file`, `org goal rm --org <org> <goalId>` | `ok`, 리더이 요청하면 `ok <proposalId>`. 목표 파일에 `ownerMinutes`, `channel`을 넣을 수 있음. | 0; 1; 2 |
| `org budget set <orgOrPersonaId> <usd>` | `ok` | 0; 1; 2 |
| `org calendar put --file`, `org calendar rm <id>`, `org calendar sync --org <id>` | `ok` (`sync`는 그 원격 팀의 내보내기를 바로 가져옴) | 0; 1; 2 |
| `org export --org <id>` | 내보내기 JSON | 0; 1; 2 |
| `org metrics [--json]` | 지표마다 한 줄 | 0; 1 |
| `org improve run`, `org improve show`, `org improve rollback` | `ok started`, `ok running` 또는 `ok hold`; 마지막 변경 또는 `none`; `ok <cycle>` | 0; 1; 2 |
| `org add-remote --id <id> --name <name> --base <scheme://host:port>` | `ok <id>` | 0; 1; 2 |
| `org update <personaId> --file <patch.json>` | `ok <personaId> <rev>` | 0; 1; 2 |
| `org skill list [--persona <id>] [--json]` | 카탈로그 스킬마다 한 줄: 페르소나가 가졌으면 `*`(아니면 `-`), 이름, 출처(`app`, `home`, `path`), 그 스킬이 든 프리셋, 설명; 페르소나 세션에서는 자기 것을 표시; `--json`은 카탈로그 | 0; 1; 2 |
| `org skill presets [--json]` | 프리셋마다 한 줄: id, 이름, 출처, 스킬들 | 0; 1; 2 |
| `org skill add <name>`, `org skill remove <name>`, `org skill preset <id>` (주인은 `--persona <id>`) | `ok <personaId> <개수>` 또는 `ok <personaId> unchanged` | 0; 1; 2 |
| `org open <workId>` | `ok <via>` (`work.open`은 그 지시서의 세션을 터미널 탭으로 다시 엽니다) | 0; 1; 2 |
| `org signal <proposalId> <kind>` | `ok` | 0; 1; 2 |
| `org pause`, `org resume` | `ok paused` 또는 `ok running` | 0; 1 |
| `org doctor` | `ok` 또는 `fail` 줄: 레지스트리 검증, 모든 페르소나 홈의 AGENTS.md가 표식으로 시작, 팀 홈이 git 저장소, 정책 검증, 페르소나마다 지속 기억 존재(없으면 `first run pending`), 스킬 카탈로그에 문제 없음, 활성 페르소나의 스킬이 모두 카탈로그에 있음 | 0; 1 하나라도 실패 |

`inbox org`는 명령 하나를 `POST /api/org/cmd`로 보내거나 GET 경로를 읽으며, 서버에 닿지 못하면 3으로 끝납니다. CLI는 자기 세션 id(위의 `sessionOf` 규칙)를 보내고, 서버가 작업 항목이나 도켓을 거쳐 행동하는 페르소나로 바꿉니다. `--owner`는 주인 명령 표시입니다. 아무에게도 대응하지 않는 세션 id를 `--owner` 없이 보내면 `unknown_actor` 코드로 거부됩니다. 세션 id가 아예 없는 호출은 주인입니다.

종료 코드 8은 stderr에 `open proposal exists: <id> <url> - use: inbox revise <id> <boardDir>, or inbox submit --new` 를 출력합니다.

`submit` 과 `revise` 는 보드 폴더의 절대 경로와 현재 폴더의 identity를 보내고, 검사는 서버가 합니다. CLI는 서버와 통신하기 전에 `ensure` 를 실행합니다. `/api/health` 를 1500ms 제한으로 확인하고, 다른 프로그램이 응답하면 3으로 끝나고, 버전이 다르면 설치된 앱 버전이 CLI 버전과 같을 때만 `/api/shutdown` 후 다시 띄우고, 아니면 `server version <x> differs from cli <y>; run install to update` 경고를 내고 실행 중인 서버를 그대로 쓰고, 응답이 없으면 서버를 띄운 뒤(이미 시작 중인 서버가 있거나(아래 서버 시작 참고) 포트가 아직 연결을 받으면 띄우지 않음. 포트를 잡고 제때 답하지 않는 서버는 바쁠 뿐 꺼진 것이 아니고, 두 번째 서버는 어차피 그 포트를 잡지 못함. 이때 CLI는 stderr에 `port <port> is held but does not answer; not starting another server` 를 쓰고, 이어지는 확인 중에 포트가 비면 그때 띄움. 끄는 서버는 할 일이 끝날 때까지 포트를 쥐고 있음) health를 최대 20번 확인합니다. 시작 중이거나 끄는 중인 서버의 503은 응답이 없는 것으로 봅니다. `INBOX_URL` 은 기본 URL을 바꾸고, `INBOX_NO_ENSURE=1` 은 서버 실행을 건너뛰고, `INBOX_WAIT_POLL_MS`(기본 2000)와 `INBOX_ENSURE_POLL_MS`(기본 500)는 확인 간격입니다.

호출자 신원. `--session <id>` 와 `--session-file <path>` 는 호출한 세션을 명시합니다. 세션 ID는 명시한 `--session` > `INBOX_SESSION` > `PI_SESSION_ID` > null 순으로 정합니다. 두 옵션이 없으면 env 동작은 그대로입니다. `--session` 만 주면 파일은 null로 기록하고, `--session-file` 은 준 값 그대로 기록하며, 그것만 주면 ID는 위 순서대로 정합니다. 경로를 읽거나 추측하지 않습니다. 값이 없거나 비었거나 `--` 로 시작하면(다음 옵션을 먹게 되면) 사용법 오류입니다. 종료 코드 1이며 `ensure` 와 모든 네트워크 호출보다 먼저 검사합니다. 다른 옵션 해석, 모르는 옵션 처리, 받아들이는 ID 형식은 바뀌지 않습니다. `sessionOf` 가 CLI의 유일한 소유 결정 지점입니다. `submit` 은 `identity.session` 으로, `revise`, `reply`, `close` 는 `session` 으로 보내고, `pending` 은 그것으로 조회합니다. `submit` 과 `revise` 는 서버의 `summary.owner` 로 `owner:` 줄을 출력하고, `--json` 출력은 그대로입니다.

소유. 바뀌지 않은 재제출(같은 hash, `existing`)은 소유자 없는 보드라도 기존 소유자, 안, 이벤트 수를 그대로 둡니다. 다른 세션이 명시적으로 `revise` 하면 소유가 옮겨질 수 있고, 자동으로 가져가는 일은 없습니다. 세션 없이 손으로 쓰는 것도 허용되며 보드는 소유자 없이 남습니다. env가 프로세스 경계를 늘 넘는 것은 아니므로(monitor 레인이나 env가 지워진 셸은 `INBOX_SESSION` 을 잃을 수 있음) 그런 레인의 에이전트는 `--session` 을 직접 넘깁니다. `pending --session <id>` 는 그 id로 `/api/here` 를 부르므로 그 세션을 살아 있는 것으로 세기도 합니다(90초 안에 `/api/here` 를 부른 세션이 살아 있는 세션). cwd 신원은 지금의 제품 키(remote 없으면 `dir/<name>`) 그대로입니다. 소스 변경은 설치 사본을 갱신한 뒤에야(`inbox install`, 이어서 `/reload` 나 재시작) 실제 세션에 반영됩니다.

Windows에서는 서버를 `Win32_Process.Create`(PowerShell, 숨김)로 만들어 호출한 터미널이 닫혀도 살아남게 합니다. WMI가 실패하거나 env 키 중 `OMO_INBOX_` 또는 `INBOX_` 로 시작하는 것이 있으면 분리된 `spawn` 으로 대신합니다.

서버 시작. 어느 서버가 돌지는 포트가 정하고, 다른 서버가 아직 읽는 중이면 실행은 서버를 새로 띄우지 않습니다. 서버는 스레드를 하나도 읽기 전에 포트를 잡고 그 소켓으로 서비스합니다. 포트를 잡지 못한 사본은 누가 포트를 쥐었는지 로그에 남기고 바로 끝나며(아래 참고), 잠금이 그 사본이나 그 실행기를 가리키면 지웁니다(실행기는 `--launched-by <pid>` 를 넘김). 그래서 두 서버가 함께 스레드를 읽는 일은 없습니다. 설정의 포트는 1-65535의 고정 포트여야 합니다. 그 밖의 값이면 사본마다 다른 포트를 받게 되므로 `config port <port> is not a fixed port 1-65535; this copy exits` 를 남기고 1로 끝납니다. 서버는 끌 때 새 요청에 503 `{ error: "closing" }` 으로 답하고, 본문이 다 오지 않은 요청은 끊고, 알림·리마인더·멈춤 감시 타이머를 취소하고, 그 뒤로는 처리 중인 요청도 타이머를 새로 걸지 못합니다. 처리 중인 요청과, 그 요청이나 타이머가 시작해 아직 쓸 수 있는 일(다음 행동 계산, 보내는 중인 알림과 그 `pushed` 표시, 조직 런타임 닫기)이 끝나기를 최대 5초 기다립니다. 그다음 스레드, pack, 기획안과 초안 쓰기를 멈추고(그 뒤의 쓰기는 `closing` 으로 실패. 그때도 돌고 있는 일, 예를 들어 끝나는 시한이 없는 fetch는 더 이상 스레드에 쓰지 못하고 `shutdown: work still running after 5000 ms can no longer write threads` 를 남김) 그제야 포트를 놓습니다. 그래서 다음 서버가 옆에서 함께 쓰는 일이 없습니다. 서버가 스레드를 읽는 동안 온 요청은 기다리고, 처리기가 붙기 전에 답한 요청은 503 `{ error: "starting" }` 을 받습니다. `launchServer()`(`ensure`, `inbox server start`, 설치가 씀)는 `<home>/server-start.lock` `{ pid, startedMs }` 를 배타적으로 만들고, 띄운 서버의 pid로 바꿔 둡니다. 포트를 잡은 서버는 누가 쥐고 있었든 잠금에 자기를 적으므로, 그 서버가 listen 하면 잠금은 더 세지 않습니다. 그 서버는 스레드를 읽기 전에 `<home>/server-bound.json` `{ pid, port, boundMs }` 도 씁니다. 포트를 쥔 프로세스만 쓰므로 실행기나 다른 사본이 바꾸거나 지울 수 없습니다. `server-bound.json`(pid는 서버보다 오래 남을 수 있으므로 그 포트가 연결을 받을 때만)이나 잠금이 살아 있고 10분이 안 된 pid를 가리키고 `server.json` 이 아직 그 pid를 가리키지 않으면(서버가 아직 스레드를 읽는 중), 다른 실행은 아무것도 띄우지 않고 `{ via: "starting", pid }` 로 답합니다(pid는 `server-bound.json` 의 것이 먼저). CLI는 그때 health만 기다립니다. pid가 없어졌거나, 10분이 됐거나, 서버가 이미 listen 한 잠금은 넘겨받습니다. 주인을 읽을 수 없는 잠금은 마지막으로 쓴 때부터 10초 동안 잡힌 것으로 봅니다. 잠금은 임시 파일의 하드 링크로 만들고 이름 바꾸기로 바꾸므로 읽는 쪽은 반만 쓴 잠금을 보지 않습니다(하드 링크가 없는 파일 시스템에서는 제자리에 만듦). 잠금은 곧 끝날 사본을 띄우지 않게 할 뿐이고, 어느 실행기든 넘겨받거나 지울 수 있습니다. 두 실행이 오래된 잠금 하나를 함께 넘겨받으면 사본 둘이 뜨고, 포트를 잡지 못한 쪽이 끝납니다. 서버가 포트를 잡은 뒤에는 잠금이 어떻게 됐든 `server-bound.json` 이 그 서버를 가리킵니다. 설치는 기다리던 실행기가 잠금을 넘기고 끝났으면 잠금이 가리키는 pid를 따라가고, 시작 중인 서버가 더 없으면 직접 서버를 시작합니다.

서버는 `--max-semi-space-size=1 --max-old-space-size=1024 --report-exclude-env --report-exclude-network` 로 돕니다. 스레드 이벤트를 모두 메모리에 두며, 이벤트 하나에 힙 약 1 KB입니다(이벤트 121,000개에 125 MB. 예전 128 MB 한도는 큰 스레드를 보여 주다 바닥났음). `<home>/logs/server.log` 에 `server pid <pid> starting (node <v>, heap <used> MB of <limit> MB)`, `server pid <pid> listening on <port> after <ms> ms (heap ...)`, `shutdown requested (<access>)`, `port <port> is held by server pid <pid>; this copy exits`, `port <port> already answers as omo-inbox; this copy exits`, `port <port> is held by another process`, `port <port> is held by server pid <pid>, still starting; this copy exits`, `server pid <pid> exit code <code>` 를 씁니다. stderr는 어디에도 남지 않으므로(WMI와 Run 값이 숨김으로 띄움), 자바스크립트가 돌기 전에 프로세스를 끝내는 치명적 오류(힙 부족 등)는 Node 진단 보고서를 `<home>/logs/fatal-report.json` 에 씁니다(compact. `--report-exclude-*` 두 인자가 환경 변수와 네트워크 인터페이스를 뺌). 다음에 시작하는 서버가 이를 `server pid <pid> died at <time>: <event> (heap <used> MB of <limit> MB; logs/fatal-report.prev.json)` 로 남기고 보고서는 `fatal-report.prev.json` 으로 둡니다. `server.json` 의 이전 서버가 종료나 died 줄 없이 사라졌으면 `server pid <pid> (listening since <time>) ended without a line: killed, or crashed outside JavaScript` 를 남깁니다.

## 보드 형식
보드는 `board.json`(스키마 `visual-board/1`)과 그것이 참조하는 파일이 담긴 폴더입니다.

```
{ title: string (필수, 비어 있으면 안 됨),
  lead?: string,
  sections?: [{ title: string, desc?: string,
    cards: [{ badge?, title?, layout?: 'one'|'two'|'', diagram?: boolean, gray?: boolean, note?, say?,
              frames: [[label, path], ...] (>= 1) }] }],
  questions?: [{ id: /^[A-Za-z0-9_-]{1,40}$/ 고유, text, help?,
    options: [{ value: /^[A-Za-z0-9_.-]{1,60}$/ 질문 안에서 고유, label, rec?: boolean, why? }] (>= 2) }],
  commentPlaceholder?: string,
  kind?: 'decision'|'report' }
```

- `kind` 가 없으면 `decision` 입니다. 다른 값은 `kind` 를 가리키는 오류입니다. `report` 보드는 질문 없는 완료 보고이므로 `questions` 항목이 하나라도 있으면 `questions` 를 가리키는 오류입니다.

- 엄격합니다. 다른 키는 오류입니다. 프로토타입의 최상위 `id` 는 무시하고, `sideSession`(문자열)은 `정할 것` 위에 회색 메모로 보입니다.
- 그림 라벨은 보드 전체에서 고유합니다. 표시는 라벨로 그림을 가리킵니다.
- `say`(카드)는 `듣기` 가 그 카드의 제목 다음에 메모 대신 읽는 말입니다. 그림을 귀로 듣고 알 수 있게 한국어로 씁니다.
- 그림 최대 60개, 질문 최대 30개. 그림이나 질문이 하나 이상 있어야 합니다.
- 그림 경로는 로컬 파일만 됩니다. URL과 절대 경로는 오류(`download the image into the board dir`)이므로 기록은 보여 준 그림을 모두 간직합니다. 상대 경로, 슬래시만, `:` 없음, 빈 / `.` / `..` 조각 없음, 200자 이하, 확장자 `.png .jpg .jpeg .gif .webp .svg .mmd`, 보드 폴더 안의 일반 파일.
- 모으는 파일: `board.json`, 참조된 그림 전부, 각 `x.svg` 옆에 `x.mmd` 가 있으면 그것도. 폴더를 훑지 않습니다. 파일 하나 20 MiB 이하, 합계 100 MiB 이하.
- 오류는 영어로 한 줄에 하나씩, JSON 경로를 앞에 붙입니다. 예: `questions[1].options: must have at least 2 options`.
- 모든 질문에는 작성자가 쓴 선택지 뒤에 `직접 입력`(값 `custom`)이 하나 더 붙습니다. 이 값은 예약돼 있어 작성자 선택지에 `custom` 을 쓰면 오류입니다. 고르면 질문 아래에 입력창이 열리고, 쓴 글이 그 질문의 답입니다.

동작하는 예시는 `skill/example/` 에 있습니다.

## Inbox 페이지
### 대화 목록 (`/`)

머리글에 `Inbox`, `알림 받기` 버튼, **Review** 버튼, `🙋 N`(내 차례인 대화 수, 숨긴 대화는 세지 않음), 링크 대화(`/live`)와 팀(`/org`)이 있습니다. Review 버튼에는 나를 기다리는 Review 수(`reviews.mine`, 보고 Review 포함)를 둥근 배지로 답니다. 0이면 배지가 없고, 5초마다 목록을 다시 읽을 때 같이 바뀝니다. 대화마다 한 줄: 제목, 제품과 브랜치, 상태(칩 `🙋 내 차례`, 가장 최근 항목이 막힘이면 `⛔ 막힘`, 알림이면 `🔔 알림`, 세션이 꺼져 있으면 회색 `세션 꺼짐` 칩도), 가장 최근 항목의 제목과 시각, 안 읽은 수, 프롬프트 캐시가 따뜻한 동안의 🔥 표시. 나를 기다리는 대화가 먼저(오래 기다린 순), 그다음 작업 중, 그다음 끝난 대화(최근 순)입니다. 나를 기다리는 대화 묶음의 제목은 `내 차례` 입니다. 숨긴 대화는 맨 끝 묶음 `숨긴 대화 N` 에만 나오고 기본으로 접혀 있습니다. `펼치기` / `접기` 로 바꾸고, 펼친 상태는 브라우저마다 `localStorage` 키 `inbox.hiddenOpen` 에 남습니다. 다음 판정이 있는 내 차례 줄은 상태 칩 바로 뒤에 회색 칩을 답니다: `할 일 없음`(done), `실행 대기`(plan), `마무리 남음`(ship). 세션이 종료됐고 판정이 plan이나 ship인 끝남 줄도 같은 칩을 답니다. ask, blocked, stalled 줄에는 없습니다.

구역들 위에 브리핑 카드 `브리핑`(브리핑 참고)이 있습니다. 부분마다 요약 줄, 그다음 항목들입니다. 항목은 링크입니다. 세션은 그 대화로, Review는 `/p/<id>` 로, 질문과 권한 요청은 그 메시지로, 미뤄 둔 일은 그 대화로 갑니다. 미뤄 둔 일에는 `완료` 도 있어 누르면 닫힙니다. `접기` / `펼치기` 는 카드를 요약 줄만 남기고 접으며, 상태는 브라우저마다 `localStorage` 키 `inbox.briefOpen` 에 남습니다(기본은 펼침). 카드는 5초마다 목록을 다시 읽을 때 같이 바뀝니다.

대화 제목은 한국어인 세션 이름, 아니면 모델이 첫 요청으로 지은 한국어 제목(omo는 세션 이름을 영어로 붙이므로 보통 이쪽), 그것도 없으면 24자로 자른 `요청: <첫 요청>` 입니다. 세션 없는 공지는 `알림` 대화로 갑니다.

나눠 보기. 창 너비가 720 CSS px 이상(`min-width: 720px`)이면 넓은 창, 그보다 좁으면 좁은 창입니다(휴대폰, 접은 Galaxy Z Fold). 넓은 창에서 `/` 는 창 너비를 다 쓰는 두 칸으로 나옵니다. 왼쪽은 340 px 고정 너비의 목록으로 따로 스크롤되고, 오른쪽은 고른 대화의 `/s/<sid>` 를 담은 `<iframe>` 이 테두리 없이 나머지 너비와 창 높이를 채웁니다. 고른 대화는 URL에 `/?s=<sid>` 로 남고 해시도 유지됩니다(`/?s=<sid>#<itemId>` 는 `/s/<sid>#<itemId>` 를 엽니다). 줄을 눌러도 페이지는 이동하지 않습니다. `history.pushState` 로 `/?s=<sid>` 를 넣고, 오른쪽을 바꾸고, 그 줄을 선택 표시(`aria-current="page"`)하므로 뒤로 가기는 앞서 고른 대화로 돌아갑니다. 5초 목록 갱신 뒤에도 선택은 남습니다. `?s=` 가 없으면 첫 줄을 고르고(`history.replaceState`), 목록이 비면 오른쪽 칸도 비어 있습니다. 목록에 없는 `?s=` 도 그대로 열고, 대화 페이지가 자기 없음 상태를 보입니다. 좁은 창에서 `/` 는 예전과 같은 목록 하나이고, `?s=<sid>` 가 있는 URL은 해시를 붙인 `/s/<sid>` 로 바꿉니다. 나눠 보기는 대화에만 있습니다. Review(`/boards`, `/p/<id>`)는 어떤 너비에서도 전체 페이지입니다.

### 대화 페이지 (`/s/<sid>`)

- 위 막대: `‹ Inbox`, 제목, 제품·브랜치 칩, 상태 칩(내 차례면 `🙋 내 차례`, 가장 최근 항목이 막힘이면 `⛔ 막힘`), 세션이 꺼져 있으면 회색 `세션 꺼짐` 칩, 🔥 표시. `과정 보기` 왼쪽에 **숨기기** 버튼이 있고, 숨긴 대화에서는 **숨김 해제** 로 바뀝니다.
- 에이전트 말풍선(왼쪽, 흰색): 종류 칩(질문 / 승인 요청 / 권한 요청 / 보고 / 막힘 / 끝남 / 진행 / 알림 / Review), 굵은 제목, 회색 `하던 일 · <context>`, 본문, 묻는 것, 선택지 버튼(★권장이 이유와 함께 맨 위, 여러 개 고르는 질문은 체크박스와 보내기, 질문마다 직접 쓰기 칸), 회색 `답이 없으면 · ...` 줄, 그리고 듣기, 원문 보기(원문을 마크다운으로 보여 줌: 제목, 목록, 인용, 표, 코드, 굵게, 기울임, https 링크. 원문 속 HTML은 글자 그대로), 더 쉽게(더 쉬운 요약 요청), 시각이 있는 아래 줄.
- 내 말풍선(오른쪽, 노란색): 보낸 내용과 상태. `보내는 중`, `전달됨 ✓`, `늦게 전달됨`, `세션이 꺼져 있어 다시 열면 전달됩니다`. 세션이 새 턴을 보류한 채 받아 둔 메시지는 `세션이 멈춰 있어 터미널에서 재개하면 처리됩니다`(Esc/Stop 뒤) 또는 `세션이 중단됐다 다시 열려 터미널에서 재개하면 처리됩니다`(실행 중 죽었다 다시 연 세션)로 표시되고, 터미널 입력이나 `/resume` 뒤에 처리됩니다. 60초가 지나도 전달 확인이 없으면 다시 보내기가 나옵니다.
- 시스템 줄(가운데, 회색): `터미널에서 답함`, `다음 작업으로 넘어감`, `시간 초과`, `Review · 열기`. 진행 항목은 상태와 상관없이 배경 없는 회색 한 줄 `<headline>` 이라, 에피소드의 줄들이 마지막 메시지 위에 남습니다.
- 시스템 줄 추가: `closed-by-owner` 로 닫히면 `닫음`, `handed-off` 로 닫히면 `새 세션으로 넘어감`. 새 세션을 띄우면 `새 세션을 여는 중`, 새 세션이 연결되면 `/s/<새 sid>` 로 가는 `새 세션에서 이어감 · 열기` 가 나옵니다.
- 머리의 `과정 보기` 토글(기본 켬, `localStorage` 키 `inbox.progressLines` 에 저장)이 진행 줄을 숨기거나 보입니다.
- 세션이 기다리는 동안 가장 최근 줄에 ` · 기다리는 중: <label>`(백그라운드 작업, 모니터, 분리 실행 작업, 하위 작업, 작업 흐름, Review 답, 질문 답, 권한 답, 목표 이어가기, 다시 불러온 뒤 확인. 보류 `hold:<source>`는 그 source의 이름으로, 그 밖의 사유는 다음 신호로 읽힙니다)이 붙고, 기다리는 desk 보드마다 새 탭으로 여는 `<title> · 열기` 가 붙습니다.
- 에피소드 마지막 메시지의 원문 보기는 에피소드를 불러와 구간의 메시지를 모두 차례대로, 시각과 함께 마크다운으로 보여 줍니다. 불러오기에 실패하면 `다시 시도` 가 나옵니다. `meta.episode` 가 없는 항목은 예전처럼 자기 원문을 보입니다.
- 아래 입력칸: 빠른 답 칩 계속해 / 승인 / 진행 / 멈춰(가장 최근 열린 항목이 turn, blocked, done이거나 대화가 작업 중일 때), `답장` 칸, 보내기. 나를 기다리는 가장 최근 열린 항목에 답하고(질문은 의견, 턴은 답장), 열린 항목이 없으면 자유 메시지를 보냅니다.
- 다음 줄: 다음 상태가 done, plan, ship, blocked, stalled인 가장 최근 열린 마지막 메시지의 말풍선은 물음 줄 뒤에 `다음 · <reason>` 을 보입니다. ask인 마지막 메시지에는 다음 줄이 없습니다.
- 다음 행동 막대: done, plan, ship이면 네 칩을 숨기고 다음 행동이 그 자리에 옵니다. 주 행동은 강조색입니다. ask, blocked, stalled이면 칩은 그대로 두고 그 뒤에 제공자 행동과 간격을 둔 외곽선 버튼 `세션 닫기` 를 둡니다. 누르면 응답이 올 때까지 다음 행동 버튼이 모두 잠깁니다. 버튼은 칩과 같은 줄에 같은 크기·모양으로 놓입니다.
- 이어가기 행동(`커밋·푸시`, `푸시`, 모델과 제공자 프롬프트)은 답장처럼 보내므로, 세션의 다음 실행이 마지막 메시지를 넘기고 입력칸은 작업 중 칩으로 돌아갑니다. 세션이 꺼져 있으면 먼저 다시 열기 시트를 엽니다.
- 닫기 시트: 경고가 있는 닫기, 또는 서버의 `confirm_required` 응답은 경고를 하나씩 적은 `세션을 닫을까요?` 시트를 `닫기`, `취소` 와 함께 엽니다. 경고가 없으면 바로 보냅니다. 상태는 `세션을 닫는 중입니다.`(살아 있는 세션) 또는 `세션을 닫았습니다.`(꺼진 세션).
- 새 세션 시트: 언제나 `새 세션에서 실행할까요?` 를 `폴더 · <dir>`, `첫 메시지 · /skill:ulw-execute <slug>`, `실행`, `취소` 와 함께 묻습니다. 상태는 `새 세션을 여는 중입니다.`, 그 뒤 새 대화로 가는 `열기` 가 붙은 `새 세션을 열었습니다.`.
- 행동 오류: `계획 파일을 찾지 못했습니다.`(plan_missing), `상황이 바뀌었습니다. 다시 확인해 주세요.`(stale, 페이지는 곧바로 새로 고칩니다), 그리고 다시 열기 문구 `세션 폴더가 없어 열지 못했습니다.`, `터미널을 찾지 못했습니다.`, `세션을 열지 못했습니다.`, `이 기기에서는 열 수 없습니다.`. 60초가 지나도 확인되지 않은 행동 말풍선은 다시 보내기 대신 `세션이 응답하지 않습니다` 를 보입니다.
- 종료된 세션(행동 가능한 닫힌 마지막 메시지, 다음 행동 절 참고)은 인계가 생길 때까지 입력칸 자리에 계획 행동과 이어가기 행동을 둡니다. 이어가기는 다시 열기 시트를 거칩니다.
- 용어: 제목, `하던 일`, 본문, 묻는 것에 나오는 요약 용어는 점선 밑줄 버튼입니다. 누르면 말풍선 안, 그 낱말 바로 아래에 뜻을 담은 팝오버가 뜹니다. 다시 누르거나 바깥을 누르거나 Escape를 누르면 닫히고 초점은 낱말로 돌아갑니다. 한 번에 하나만 열리고, 주기적으로 다시 그려도 열린 채로 남습니다. `용어 ·` 줄은 없습니다.
- 에이전트 말풍선 아래 줄은 듣기로 시작합니다. 누르면 제목, `하던 일` 과 맥락, 본문, 묻는 것, 말풍선에 보이는 선택지(질문 문구, 그다음 번호, 라벨, 추천, 이유. 권한 요청은 버튼 이름)를 한국어(ko-KR)로 읽습니다. 읽는 동안 버튼은 멈추기, 끝나면 다시 듣기입니다. 다른 메시지를 읽기 시작하면 앞의 것은 멈추니 한 번에 하나만 나옵니다. 누르지 않으면 아무것도 읽지 않고, 브라우저에 음성 기능이 없으면 버튼을 숨깁니다.
- 다시 열기 시트: 세션이 꺼진 대화에 무엇이든 보내면(입력칸, 빠른 답 칩, 선택지, 권한 버튼, 의견이나 답장, 다시 보내기) 먼저 시트가 뜹니다. 제목은 `세션이 꺼져 있습니다`, 설명은 `다시 열면 이 답을 바로 전달합니다.`, 버튼은 `다시 열고 보내기` 와 `나중에 전달` 입니다. Escape나 어두운 바탕을 누르면 보내지 않고 닫히며 쓴 글은 남습니다. `나중에 전달` 은 예전처럼 답을 저장합니다. `다시 열고 보내기` 도 똑같이 저장하고, 저장이 됐을 때만 PC에 세션을 다시 열어 달라고 합니다(세션 깨우기와 수집 참고). 입력칸 상태 줄은 `세션을 여는 중입니다.` 다음에 `세션을 열었습니다. 연결되면 전달됩니다.`, `세션 폴더가 없어 열지 못했습니다. 답은 다음에 열 때 전달됩니다.`, `열 세션을 찾지 못했습니다. 답은 다음에 열 때 전달됩니다.`, `터미널을 찾지 못했습니다. 답은 다음에 열 때 전달됩니다.`, `세션을 열지 못했습니다. 답은 다음에 열 때 전달됩니다.`, `이 기기에서는 열 수 없습니다. 답은 다음에 열 때 전달됩니다.` 중 하나가 되고, 세션이 이미 살아 있었으면 비웁니다. 더 쉽게는 시트를 거치지 않습니다. 숨기기에 실패하면 같은 줄에 `숨기지 못했습니다.` 가 나옵니다.
- 페이지가 보이는 동안 3초마다 `GET /api/threads/<sid>?since=` 를 부릅니다. 세션 글은 항상 글자로 넣고 HTML로 넣지 않습니다.
- 넓은 창에서 최상위 창으로 열리면(열 때나 너비가 바뀔 때) 해시를 붙인 `/?s=<sid>` 로 바뀌므로, 알림을 누르면 나눠 보기로 옵니다. 나눠 보기의 iframe 안에서는 끼워진 모드입니다. `<html>` 에 `data-embed` 가 붙고, `‹ Inbox` 를 숨기며, 다른 페이지로 가는 링크(`/p/...`, `/boards`)는 최상위 창에서 엽니다(`<base target="_top">`, `target="_blank"` 링크는 그대로). 끼워진 페이지는 바꿔 이동하지 않습니다. 나머지는 위와 같습니다.
- 폰에서 질문 도구에 닿을 수 없으면 말풍선에 `터미널에서 답해 주세요`, reload 뒤에는 `리로드 후에는 터미널에서 답해 주세요` 가 나오고, 폰 답은 후속 메시지가 됩니다.

새 페이지는 `Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'self'` 을 보냅니다.

### 기획안 페이지 (`/p/<id>`)

Review 목록은 `/boards` 에 있습니다(제목과 머리말 `Review`, 탭 제목 `(N) Review`, 상태 거르기와 칩 `🙋 내 차례`). 페이지 글에서는 Review라고 부릅니다(`이 Review를 AI와 이야기하기`, `이미 끝난 Review입니다.`, `Review를 찾을 수 없습니다.`). 소유 세션을 아는 기획안 페이지에는 그 대화로 가는 `‹ 대화` 링크가 있습니다.

- 페이지 안의 그림: 마우스나 펜으로 그림 위를 끌면 그 자리에서 번호 붙은 네모가 그려집니다. 다른 도구는 뷰어에 있습니다. 터치는 페이지 안에서 그리지 않으므로 그림 위에서 손가락을 움직이면 페이지가 스크롤됩니다.
- 끌지 않고 그림을 탭하거나 클릭하면(움직임 8 px 미만) 그 그림이 뷰어에서 전체 화면으로 열립니다. 그림 파일과 렌더된 `.mmd` 도식 모두 됩니다.
- 뷰어는 페이지 위에 뜨는 대화 상자이고, 위 막대에 그림 라벨, `표시하기`, `닫기` 가 있습니다. 그림은 처음에 화면에 맞춰 보입니다. 두 손가락 핀치로 두 손가락 가운데를 중심으로 확대·축소(1배~8배)하고, 한 손가락이나 마우스 드래그로 이동하고, 마우스 휠은 커서를 중심으로 확대·축소합니다. 그림을 화면 밖으로 끌어낼 수는 없습니다.
- 보드에 그림이나 도식이 둘 이상이면 뷰어를 닫지 않고 페이지 순서대로 모두 넘겨 볼 수 있습니다: 그림 영역 왼쪽·오른쪽 끝의 `‹`, `›` 버튼, ←·→ 키(아래쪽 칸에 글을 쓰는 동안은 제외), 그림이 1배이고 끌어 그리는 도구로 그리는 중이 아닐 때 한 손가락으로 왼쪽이나 오른쪽으로 거의 옆으로 60 px 이상 밀기. 위 막대에 `2 / 5` 처럼 위치가 나옵니다. 처음과 마지막 그림에서 멈추며 그쪽 버튼은 사라집니다. 넘길 때마다 다음 그림이 화면에 맞춰 열리고, `표시하기` 와 고른 도구는 그대로이며, 그 그림의 표시가 그려집니다. 표시는 쓰는 대로 저장되므로(초안 참고) 다른 그림으로 넘어가도 사라지지 않습니다.
- `표시하기` 는 그리기를 켜고 위 막대 아래에 도구 줄을 보입니다: `네모`, `동그라미`, `화살표`, `번호`, `글자`, `되돌리기`. 그리기는 `표시하기` 를 다시 누를 때까지 켜져 있어 여러 표시를 이어서 그립니다. 두 손가락은 여전히 핀치와 이동입니다. 네모, 동그라미, 화살표는 한 손가락이나 마우스로 끌어 그리고(화살표는 끈 끝을 가리킴), 번호와 글자는 탭이나 클릭으로 놓습니다. 이미 있는 표시를 탭하면 대신 그 표시가 선택됩니다. `되돌리기` 는 이 페이지에서 만든 표시 중 남아 있는 가장 새것을 지웁니다. 여기서 만든 표시는 페이지 안의 네모와 함께 `표시한 곳` 에 나열됩니다. 그림 기준으로 정규화되고, 번호가 붙고, 크롭과 함께 의견으로 전송됩니다.
- 이 그림의 표시는 뷰어에도 그려집니다. 표시를 탭하면 선택되고, 새로 그린 표시는 선택된 채로 시작합니다. 그러면 뷰어 아래쪽에 번호, 칸 하나, `지우기` 가 나타납니다. 칸은 표시의 의견(`의견`)이고, 글자 표시에서만 그림에 그려지는 글자(`글자`)입니다. 새 글자 표시는 커서를 그 칸에 둡니다. 이 칸은 `표시한 곳` 목록에 보이는 것과 같고, `지우기` 는 모든 곳에서 표시를 지웁니다. 어느 표시도 아닌 곳을 탭하면 아래쪽 칸이 들어갑니다. 화면 키보드가 올라오면 칸은 키보드 위로 옮겨집니다.
- 지난 안이나 끝난 기획안에서도 뷰어는 확대·이동용으로 열리지만 `표시하기` 와 아래쪽 칸은 없습니다.
- 2안부터 제목과 요약 사이에 `이 안이 나온 이유` 카드(보고 보드는 `이 갱신이 나온 이유`)가 나옵니다. 보고 있는 안이 나오게 된 과정을 차례대로 보여 줍니다: 앞 안에 보낸 내 의견, 세션 답, 그리고 고친 안의 메모. 줄 모양은 `대화` 와 같고, `대화` 는 아래에서 모든 이벤트를 그대로 보여 줍니다. 1안에는 카드가 없고, 앞에 의견, 답, 메모가 하나도 없는 안에도 없습니다.
- `대화` 와 `이 안이 나온 이유` 카드는 하늘색 바탕의 대화처럼 보입니다: 내 의견(답, 의견, 네모)은 이름 없이 오른쪽 노란 말풍선, 세션 답은 `🤖 세션 답` 이름을 단 왼쪽 흰 말풍선, 제출·고친 안·끝남은 가운데 작은 줄과 회색 띠의 메모로 나옵니다.
- `재요청` 은 답, 의견, 네모를 보내고 세션에 수정안을 요청합니다. 셋 중 하나는 있어야 합니다. `직접 입력` 답은 입력창에 글이 있어야 답으로 칩니다. 칸을 비운 채 고르면 두 버튼 모두 `직접 입력 칸이 비어 있습니다.` 를 보이고 그 칸으로 옮겨 갑니다. 글자가 빈 글자 표시도 같은 식으로 `글자 칸이 비어 있습니다.` 를 보이고 멈춥니다. `승인` 은 같은 내용을 보내면서 기획안을 승인합니다. 세션은 다시 보여 주지 않고 작업한 뒤 기획안을 닫습니다. 대화 기록에는 승인만 표시됩니다. 두 버튼은 처음 누를 때 잠기므로 한 번 누르면 한 번만 보냅니다. 보내지면 Inbox로 돌아가고, 실패하면 이유를 보이며 페이지에 남습니다. 닫기 버튼은 없습니다. 작업이 끝나면 세션이 `inbox close` 로 기획안을 닫습니다.
- 초안. 표시(그림, 도구, 위치, 글자, 목록이나 뷰어에서 쓴 메모), 전체 의견, 고른 답은 쓰는 대로 저장됩니다. 이 탭의 `localStorage` 사본(`inbox.draft.<id>.<tab>`, 탭마다 하나, 서버가 확인하기 전까지만 둠)에는 바로, 서버(기획안 옆 `draft.json`)에는 마지막 변경 0.7초 뒤에 저장되므로, 같은 Review를 어느 기기에서 다시 열든 브라우저를 다시 켜든 `초안을 불러왔습니다.` 와 함께 돌아옵니다. 보내기 줄 아래 한 줄이 `저장 중…`, `저장됨`, `저장하지 못했습니다.`(5초마다 다시 시도)를 보이고, 서버가 확인하지 않은 변경이 있으면 페이지를 떠나기 전에 묻습니다. 저장할 때마다 어느 서버 버전 위에 쓰는지 밝힙니다. 그 사이 다른 탭이나 기기가 저장했으면 아무것도 덮어쓰지 않고 `다른 창에서 고친 초안이 있습니다.` 와 `불러오기`(저쪽 것 가져오기), `덮어쓰기`(이쪽 것 남기기)를 보입니다. 초안은 쓴 안 번호를 적고 네모마다 자기 안을 기억합니다. 새 안이 올라와도 초안은 그대로이고, 의견과 답은 새 안에서 돌아오며, 이전 안의 네모는 그 탭에 남습니다(`1안 · 표시 1`). 그 네모만 남았으면 `초안을 불러왔습니다.` 를 보이지 않습니다. 충돌 줄이 보이는 동안 `재요청`, `승인`, `확인` 은 꺼집니다. 보내기는 남은 변경을 먼저 저장하고 실어 보내는 초안 버전을 밝힙니다. 보내기가 확인되면 서버 초안이 아직 그 버전일 때만 의견, 답, 보낸 안의 네모를 지우므로, 다른 탭이나 기기가 더 새로 저장한 초안은 남습니다. 보내기가 실패하면 아무것도 지우지 않으며, 기획안이 닫히면 초안을 지웁니다.
- 보고 보드(`kind: report`)는 `재요청` 과 `승인` 대신 `확인` 버튼 하나를 보입니다. 의견과 네모를 담아 verdict `ack` 를 보냅니다. 머리글에 `보고` 칩이 붙고, 안 탭, 이벤트 표시, 새 안 배너는 `n안` 대신 `갱신 n` 으로 읽으며, `정할 것` 카드는 질문 없이 `확인` 으로 보입니다. `kind` 가 없는 요약은 결정 보드로 그립니다.
- Inbox는 보고 보드에 `보고` 칩과 `갱신 n` 을 보이고, `보고 N` 개수를 보이며, 열린 보고 보드를 결정 보드 다음에 따로 제목을 달아 묶습니다.
- `닫기`, Esc, 휴대폰의 뒤로 가기 동작으로 닫습니다. 뷰어는 히스토리 항목 하나이므로 뒤로 가기는 뷰어만 닫고 페이지는 그 자리에 남습니다.
- 제목 옆 `듣기` 는 보고 있는 안을 기기 자체 목소리(Web Speech `speechSynthesis`, 한국어)로 읽습니다. 순서: 가장 최근 일이 세션 답이면 그 답, 2안부터는 `이 안이 나온 이유` 카드(그 안의 의견과 답, 그다음 고친 안의 메모), 제목, 요약, 구획마다 구획 제목과 카드별 제목과 `say`(없으면 메모), 질문마다 선택지(추천인 것은 추천이라고 말하고 `why` 도 읽음), 마지막으로 `여기까지입니다`. 읽는 동안 버튼은 `멈추기` 가 되고, 화면이 넘어가도 왼쪽 아래에 떠 있는 `멈추기` 가 남아 있으며, 읽고 있는 카드에 테두리가 생기며 화면 가운데로 옵니다. 중간에 멈추면(`멈추기`, 음성 엔진 오류, 페이지가 뒤로 가 있는 사이 엔진이 말을 끊은 경우) 버튼은 `이어 듣기` 가 되어 읽던 조각부터 이어 읽고, 옆의 `처음부터` 는 처음부터 읽습니다. 끝까지 읽으면 다시 `듣기` 가 됩니다. 다른 안으로 바꾸면 멈추고 읽던 자리도 잊습니다.
- 말로 답하려면 `전체 의견` 에서 폰 키보드의 마이크를 씁니다. 의견 하나로 모든 질문에 답해도 됩니다.

### Live (`/live`)

음성비서와 말하는 페이지입니다. 큰 버튼을 한 번 누르면 대화가 시작됩니다. 답을 끊으려면 상태 칩을 누르세요. 버튼 아래 입력창은 같은 대화로 글을 보냅니다. 업체가 돌지 않을 때 글을 보내면 `text` 업체가 시작됩니다. 위에는 상태 칩(대기 중, 연결 중, 듣는 중, 생각 중, 말하는 중, 대화 중, 마이크 막힘, 오프라인, 쓰는 업체. `연결 중`과 `생각 중`은 3초를 넘기면 지난 초를 정수로 붙여 `연결 중 4초`처럼 보임), 그 아래 GPT-Live 대화의 사용량(Live voice 참고), 주제 줄, 대화가 보여 주는 카드(되읽기 전문과 본문, 버튼이 있는 초안 판, 결정 카드, `show` 카드, 총괄에게 넘긴 요청마다 하나씩인 카드. Live voice 참고)가 있습니다. 주제 줄의 열린 주제는 버튼이라, 누르면 그 주제로 돌아갑니다(move `resume`인 `topic.move`). 대화에서 고른 결정 답안은 확인 카드에 바로 뜹니다. 세션에 보내지 못한 말은 `보내지 못했습니다 · <세션>` 카드로 뜹니다. 업체가 처음 듣기 시작한 뒤 알린 오류는 대화에 `<업체> 오류: <코드>` 줄로 더해지고, 마이크를 막은 경우는 대신 마이크 막힘으로 보입니다. 명단에는 페르소나 것이 아닌 inbox 세션만 나옵니다(`state.personaSessions`).

`주머니 잠금`은 화면을 덮어 주머니 속 폰이 아무것도 누르지 못하게 합니다. 1.5초 길게 누르면 풀립니다(`?hold=<ms>`는 QA용으로 줄이기만 합니다). 페이지는 `?c=<convId>`가 가리키는 대화를, 없으면 이 브라우저의 마지막 대화를 이어 갑니다. Live voice 참고.

### Organization (`/org`)

팀 보드입니다. 첫 화면에서는 총괄 이름과 홈의 기밀 여부만 정합니다. 조직이 스스로 시작하는 동안 열 위에 단계 줄이 `조사`, `컨설팅`, `조직안`, `끝`을 보여 주고, 흐름이 멈추면 `대기` 표시와 `다시 진행` 버튼이 나옵니다. 조직안 카드는 팀마다 리더, 주 예산, 최종 목표를, 사람마다 맡는 일 한 줄을, 목표는 부모 아래에 모두 나열합니다. 로컬 팀 블록마다 `이름 바꾸기`와 `없애기`(그 자리 확인)가 있고, `busy` 답이면 블록에 ID를 보여 줍니다. 설정 후에는 각 팀의 리더와 예산, 분기·월간·주간 목표 트리가 보입니다. 표시할 목표가 없는 팀은 `설정`에서 추가합니다. 담당자 목록에서는 예산과 스킬을 보고 모델과 사고 수준을 바꿀 수 있습니다. 조직안 카드는 사람마다 시작할 프리셋을 보여 줍니다. 조직안이 정한 것, 없으면 종류별 프리셋(리더 `head`, 담당자 `common`)입니다. 채용 양식에는 `프리셋`(기본 `공통`)이 있습니다. 그 밖에 내 결정, 열린 일, 일정과 충돌, 음성 업체 설정 및 멈춤·재개를 표시합니다. 폰에서는 열린 결정이 먼저 표시됩니다.

`나` 구역에는 주인의 일과 줄(일과를 모르면 `아직 모름`), 총괄이 배운 것(선호와 정정마다 `삭제`), 출처마다 상태와 이유, 못 놓은 내 시간 줄이 나옵니다. `일정`에서 주간 계획 항목은 `내 시간` 칩과 목표 제목, 팀 이름을 답니다. 목표 양식에는 주간 목표용 `내 시간(분)`이 있습니다.

### Operations (`/ops`)

조직이 돌리는 세션을 한 화면에 보여 주는 전체 화면입니다. `/org` 머리의 `운영 현황`에서 엽니다. 최근 7일 안에 띄운 페르소나 세션과 아직 도는 세션을 최신순으로 보여 주고, 위에 네 가지 수를 둡니다. `진행 중`(프로세스가 돈다), `대기`(일이 보류이거나 검토·조율·결정을 기다리거나 다음 확인 시각이 남았다), `멈춤`(일은 열려 있는데 프로세스가 없다), `끝남`(일이나 안건이 끝났거나 일이 다른 세션으로 옮겨 갔다)입니다. 수나 팀을 누르면 목록이 걸러집니다. 세션마다 일 제목, 팀, 페르소나, 스레드 이름, 띄운 시각, 하위 작업 트리, 연결된 작업트리를 보여 줍니다. 옆 열은 알려진 작업트리마다 저장소, 브랜치, GitHub 링크, 연결된 세션을 보여 줍니다. 세션이나 하위 작업이 작업트리 안에서 돌거나 `edit`/`write`로 그 안의 파일을 썼을 때만 연결합니다. 셸 명령으로만 쓴 작업트리에는 세션이 나오지 않습니다. 추측해 채우지 않습니다. 서버가 읽지 못한 값은 `확인 안 됨`으로 표시합니다.

## 브리핑
브리핑은 세 가지를 짧은 몇 줄로 답합니다. 폰에서 읽거나 듣기 좋게 씁니다: 세션마다 어디까지 왔는지, 내 결정을 기다리는 것, 미뤄 둔 일. `inbox brief`, `GET /api/brief`, `/` 의 카드가 같은 문장을 보입니다.

- `지금 상태`: 대화마다 항목 하나, `<제목>, <상태>. <내용>`. 숨긴 대화와 `알림` 대화는 뺍니다. 최근 48시간 안에 항목이 생겼거나 내가 활동한 세션, 또는 내가 처리할 일이 남은 세션을 표시합니다. 마지막 턴의 질문에는 아래 기한을 적용합니다. 아래 상태 순서대로, 같은 상태에서는 최근 활동부터 표시합니다. 요약 줄은 `지금 상태: 세션 N개, 결정 기다림 a, 멈춤 b, 진행 중 c, 끝남 d.`이고 목록에 포함된 세션만 세어 0이 아닌 수만 씁니다. 표시할 세션이 없으면 집계 대신 `없음`으로 씁니다. 목록에서 빠진 오래된 일반 세션과 마지막 턴의 질문은 각각 `그 밖에 오래된 세션 N개.`, `오래된 질문 N개.`로 같은 줄에 덧붙입니다. 대화 제목은 inbox가 요약에서 얻은 제목 등 저장된 제목을 쓰고, 없으면 `이름 없는 세션`으로 표시합니다. 첫 요청 원문은 읽지 않습니다.
  - `결정 기다림`: 열린 질문·권한 요청(묻는 말 또는 제목), 내 결정을 기다리는 Review(제목), 열린 최종 메시지의 다음 상태가 `ask`(묻는 말 또는 다음 상태의 이유) 또는 `plan`(다음 상태의 이유)인 경우를 이 순서대로 표시합니다. 열린 최종 메시지만 답을 기다리는 세션은 마지막 항목이나 내 활동 중 더 최근 시점부터 7일을 넘기면 개별 표시 대신 `오래된 질문`에 넣습니다. 열린 질문·권한 요청과 열린 결정 Review에는 브리핑 기한을 적용하지 않습니다.
  - `멈춤`: 막혔거나 진행이 멈춘 열린 최종 메시지는 내가 처리해야 합니다. 내용은 `막힘: ` 또는 `진행 없음: ` 뒤에 그 제목을 붙입니다. 내가 중단한 최근 최종 메시지도 `멈춤`이며 `중단함: ` 뒤에 제목을 붙입니다.
  - `진행 중`: 돌아가는 일입니다. 최근 항목 제목이 있으면 `지금: ` 뒤에 붙입니다.
  - `끝남`: 보고나 턴이 끝난 경우로, 세션이 켜져 있어도 `끝남`입니다. 줄의 다음 상태가 `done`이 아니고 표시 문구가 있으면 `다음: ` 뒤에 붙이고, 아니면 최근 항목 제목을 씁니다.
  - 멈춤·진행 중·끝남에 쓰는 항목 제목에서만 `, :`처럼 깨진 구분자 뒤의 조각을 지웁니다. 묻는 말과 미뤄 둔 일에는 이 처리를 하지 않습니다.
- `내 결정 기다림`: 나를 기다리는 열린 결정 Review(상태 `mine`, 보고 Review는 빠짐)와 숨기지 않은 대화의 열린 질문·권한 요청 항목, 오래된 순서. 항목은 `Review, <제목>. <기다린 시간>.`, `질문, <대화 제목>. <ask 또는 제목>. <기다린 시간>.`, `권한 요청, <대화 제목>. <ask 또는 제목>. <기다린 시간>.` 이고, 기다린 시간은 Review의 마지막 제출·수정·의견 이벤트나 항목이 생긴 때부터 `방금`, `<n>분째`, `<n>시간째`, `<n>일째` 입니다. 요약 줄은 `내 결정 기다림: N건.`
- `미뤄 둔 일`: 에이전트가 `inbox defer` 로 기록한 항목, 오래된 순서, `<글>. <제품 이름>, <대화 제목>, <M월 D일>.`. 기록은 그 세션의 대화에 속하고 세션이 끝나도 남습니다. 카드의 `완료` 나 `inbox undefer <deferId>` 가 닫습니다. 요약 줄은 `미뤄 둔 일: N건.`
- 항목이 없는 부분은 `<부분>: 없음.` 입니다. 부분마다 항목은 최대 5개이고, 나머지는 `외 N건.` 입니다.
- 항목 문장에는 경로, URL, 항목·Review·미룬 일 id, 코드, 표가 들어가지 않습니다. 이런 것은 지우고, 조각마다 자릅니다(제목 24자, 내용 60자, 미룬 일 글 80자). id는 카드의 링크에만 남습니다.
- `/api/brief` 의 항목마다 그 대화나 Review의 제품 키 `product`(목록이 쓰는 키, 예: `github.com/<owner>/<repo>`. 모르면 null)가 붙어 있어 프로젝트별로 묶을 수 있습니다. 카드와 `text` 는 이것을 쓰지 않습니다.
- `text` 는 부분마다 요약 줄 뒤에 항목마다 `- <항목>` 줄(그리고 `- 외 N건.`)을 두고, 부분은 위 순서로 한 줄씩 이어 씁니다.
- 사용자가 일을 미루면(`나중에`, 세워 둔 갈래) 에이전트가 기록합니다: `node "<home>/app/bin/inbox.mjs" defer <글>`. 세션은 다른 명령처럼 `--session`, `INBOX_SESSION`, `PI_SESSION_ID` 에서 정합니다.

## 데이터 구조
```
<home>/
  app/                 저장소의 설치 사본
  data/proposals/<id>/ 기록 (서버만 씀)
    proposal.json      { v: 1, id, title, created, product, feature, session, kind }, 한 번만, 마지막에 씀
    revs/<n>/...       안마다 복사한 보드 파일
    events/<seq6>-<type>.json
    crops/<seq6>-<n>.png
    crops/<seq6>-v<i>.png   표시가 있는 그림 전체에 표시를 그린 것
    draft.json         { v, rev, at, comment, answers, answerTexts, marks: [{ rev, tool, frame, x, y, w, h | x2, y2 | text, comment }] }, 보내기 전 초안. 닫히면 지움
  data/threads/<sid>/  세션 대화마다 폴더 하나
    thread.json        { v: 1, session, cwd, product, feature, worktree, branch, title, titleSource, firstRequest, created, ended, sessionFile, hidden }
    events/<seq6>-<type>.json   item, summary, answer, delivered, bridge, state, pushed, closed, activity, cache, read, next, actions, handoff, deferred, undeferred, followup
    events.pack.json   { v: 2, names, events }: 이름을 적은 이벤트 파일들의 이벤트를 한 파일에(대화 참고)
  data/live.json       세션 -> 마지막 /api/here 시각(epoch ms). 서버를 다시 시작해도 살아 있음을 되살림
  data/views.json      { v: 1, views: { <Review id>: <ISO 시각> }, shown: { <Review id>: { rev, at } } }: Review 페이지를 오너가 마지막으로 본 시각과, 수정본의 기본값이 처음 보인 시각(다시 정리, 보드 깨우기 참고)
  data/board-followups.json   { v: 1, boards: { <Review id>: [{ at, why, guess, form, reason }] } }: Review에 보낸 다시 정리 기록
  mailbox/<session>/<file>.json   확장을 기다리는 답과 보드 의견. 전달 후 지움
  ledger/<session>.json   확장이 이미 처리한 전달 id
  control/<session>/<deliveryId>.json   확장을 기다리는 세션 제어 파일(close, run)
  takeover.json        takeover가 쓰고 handback이 이름을 바꿈
  push/vapid.json      서버의 VAPID 키 쌍. 한 번만 만듦
  push/subscriptions.json   알림을 켠 브라우저들
  server-start.lock    { pid, startedMs }: 시작 중인 서버(서버 시작 참고)
  server-bound.json    { pid, port, boundMs }: 포트를 쥔 서버(서버 시작 참고)
  logs/server.log  logs/fatal-report.json   서버 기록과 치명적 오류 보고서(서버 시작 참고)
  logs/  config.json  server.json  launch-hidden.vbs
```

대화:

- 항목 id는 `i-YYMMDD-xxxxxx`. 종류 `question permission turn blocked done progress board notice`, 정책 `needs-you progress quiet fyi`. `_notices` 대화는 세션 없는 공지를 담습니다.
- 묶음. 대화는 `events.pack.json` `{ v: 2, names, events }` 과, 묶음이 이름을 적지 않은 이벤트 파일을 모두 읽습니다. Windows에서 이벤트 128,000개를 파일마다 읽으면 85-134초 걸렸고, 묶음은 약 1초입니다. 이벤트 파일은 한 번 쓰고 고치지 않으므로 묶음은 그 사본이며 파일과 맞춰 보지 않습니다. 묶음은 `v` 가 2이고, 이름마다 아직 있는 서로 다른 이벤트 파일이며, 그 옆의 이벤트 seq가 그 이름이 시작하는 seq일 때만 유효합니다. 그 밖의 묶음은 없는 것으로 보고 이벤트 파일을 모두 읽습니다. 이벤트는 seq, 다음은 파일 이름 순으로 정렬하고, 새 이벤트의 seq는 읽었든 못 읽었든 이벤트 파일 이름이 시작하는 가장 큰 seq 다음입니다. 서버는 listen 한 뒤 이벤트가 있는데 묶음이 없는 대화와, 묶음 밖의 이벤트가 50개 이상인 대화를 메모리의 이벤트로, 이벤트마다 읽거나 쓴 파일과 함께 묶습니다. 시작할 때 읽지 못한 이벤트 파일은 메모리에 없으므로 어느 묶음도 그 이름을 적지 않고, 다음 시작이 그 파일을 읽습니다. 그래서 시작할 때는 그 대화의 묶음 밖에 있는 이벤트 파일만 읽습니다. 묶은 뒤에 쓴 파일과, 지난 시작이 읽지 못한 파일입니다. 묶음은 이벤트 루프 한 번에 대화 하나씩, 임시 파일에 쓴 뒤 이름을 바꿔 만들고(쓰다 죽으면 아무도 읽지 않는 임시 파일만 남음), `packed <n> threads in <ms> ms` 를, 쓰기가 실패하면 `pack <sid> failed: <why>` 를 남기고 이전 묶음은 그대로 둡니다.
- 에피소드 항목에는 `meta.episode` 가 있습니다. 줄(`progress`)은 `{key, seq, opener, openedAt}`, 마지막 메시지는 `{key, opener, openedAt, closedAt, closeReason, lines, turns, interjections, questions}`. 키는 `e:<sid>:<에피소드가 열릴 때 세션 기록 마지막 항목의 시각>` 이라 확장 사본마다 같은 키가 나옵니다.
- `state` 이벤트 `{state: "waiting"|"resumed", reasons, boards}` 는 줄이 기다리는 이유를 적고, 항목은 가장 최근 것을 `item.state` 로 보입니다. `pushed` 이벤트는 항목의 푸시를 보냈다는 기록이라, 서버를 다시 시작해도 다시 보내지 않습니다.
- `activity` 이벤트는 `cause`(`owner` 나 `system`, 없으면 `owner`)를 담습니다.
- 항목 상태: 닫혔으면 `closed`, 아니면 답에 맞는 `delivered` 가 없을 때 `answered`, 아니면 `delivered`, 아니면 `open`. 24시간이 지나도 열린 질문과 권한 요청은 `expired` 로 닫힌 것으로 읽습니다.
- `thread.json` 키 `sessionFile`(문자열 또는 null, 기본 null. 확장이 알려 준 세션 파일로, 다시 열기에 씀)과 `hidden`(불리언, 기본 false). 이 키가 없는 예전 thread.json은 null과 false로 읽습니다.
- `thread.json` 키 `executes`(문자열 또는 null, 기본 null): 이 세션이 직접 실행하는 계획 slug로, 첫 입력 원문에서 읽습니다. `next` 이벤트 `{itemId, next}` 는 마지막 메시지의 판정을, `actions` 이벤트 `{producer, actions}` 는 제공자의 목록을, `handoff` 이벤트 `{itemId, to, via, status, slug}` 는 새 세션 띄우기를 저장합니다(`via` 는 `orca`, `wt`, `sink`, `status` 는 `launching`, `connected`).
- `deferred` 이벤트 `{deferId, text}` 는 나중으로 미룬 일을 기록하고(id `d-YYMMDD-xxxxxx`, 글 1~300자), `undeferred` 이벤트 `{deferId, by}`(`owner` 나 `session`)가 그것을 닫습니다. 세션이나 항목을 닫아도 이 기록은 그대로입니다.
- 닫힘 이유에 `session-closed`(`세션 닫힘`) 외에 `closed-by-owner`(`닫음`)와 `handed-off`(`새 세션으로 넘어감`)가 있습니다.
- 대화 상태. 세션이 90초 안에 `/api/here` 를 불렀거나 90초 안에 그냥 bye(`/reload`)를 보냈으면 살아 있습니다. 열린 needs-you 항목이 있고 세션이 살아 있거나, 세션이 꺼졌는데 열린 항목이 아직 묻고 있으면(하는 일 참고) `needs-you`, 아니면 살아 있을 때 `working`, 아니면 `ended`. 목록 줄과 대화 보기에는 `live`, `off`(살아 있지 않은데 needs-you, `_notices` 는 늘 false), `hidden` 이 붙습니다.
- `delivered.how` 는 `bridge`, `message`, `late-message`, `dropped`(터미널이 먼저 답함), `refused`, `control`(세션 제어 파일 적용). 엔진이 `held` 를 반환하면 이미 접수된 메시지이므로 다시 보내지 않고 확인합니다. Stop이나 물려받은 보류 없이 모델이 대화를 두 번 연달아 거부해 생긴 보류(`blocked_by_history`, 터미널 입력이나 모델 변경으로 풀림)면 detail은 `held:refused`, 그것들 없이 `ctx.getPauseState()` 가 `interrupted-run` 보류만 알리면 `held:interrupted`, 그 외에는 `held:stop` 입니다. `ctx.getPauseState()` 로만 보류를 알리는 이전 엔진에도 같은 detail을 씁니다.
- 우편함 파일은 `{v:1, type, ...}`: `item-answer`(itemId, kind, deliveryId, payload, text), `explain`(itemId), `followup`(itemId 또는 proposalId, tier, form, why, guess, reason. 다시 정리 참고), `board-feedback`(desk의 형식. `type` 없는 파일은 보드 의견).

기획안:

- id는 `YYMMDD-xxxx`. JSON은 모두 임시 파일에 쓴 뒤 이름을 바꿉니다. 안은 `revs/<n>.tmp-<rand>` 에 복사한 뒤 다 되면 이름을 바꾸고, 색인 재구성은 `proposal.json` 이 없는 폴더와 `*.tmp-*` 폴더를 무시합니다.
- 이벤트: `submitted`, `feedback`, `reply`, `revised`, `closed`. 1부터 번호를 매기고 재사용하지 않습니다. `submitted` 와 `revised` 는 내용 `hash` 를 가집니다.
- 상태: `closed` 가 있으면 `closed`, 아니면 세션 답장을 건너뛰고 마지막이 `feedback` 일 때 `theirs`(내 의견이 세션을 기다리는 중, 승인이면 `approved`), 그 외는 `mine`(내 답을 기다리는 중). 답장은 상태를 바꾸지 않습니다. 의견 뒤에는 세션이 수정안을 올리거나 닫을 때까지 `theirs` 로 남습니다. 화면에는 `끝남`, `🤖 처리 중`, `🙋 내 차례` 로 나옵니다.
- 소유자는 세션 id가 있는 마지막 이벤트의 세션입니다.
- `kind` 는 제출 때 `proposal.json` 에 쓰고 모든 요약에 `kind` 로 보입니다. 없는 기록은 `decision` 으로 읽습니다. revise는 kind를 유지하고, 보드의 kind가 다른 revise는 400 `bad_input` 입니다.
- 의견 이벤트의 `answers` 는 질문 id마다 고른 선택지 값입니다. `custom` 답은 같은 id로 `answerTexts` 에 글도 들어 있습니다(앞뒤 공백을 떼고 1~2000자). `answerTexts` 에는 그 밖의 것이 없습니다. 의견 메시지는 이를 `<질문> -> 직접 입력: <글>` 로 읽고, `inbox show` 는 이벤트 아래에 답을 하나씩 보입니다.
- 의견 이벤트의 `marks` 는 `{ n, tool, frame, ..., comment, crop, where }` 입니다. `tool` 은 `box` 나 `ellipse`(`x y w h`), `arrow`(시작 `x y`, 끝 `x2 y2`), `pin`(`x y`, 번호 `n` 으로 보임), `text`(`x y` 와 `text`, 1~200자)입니다. `tool` 이 없는 표시는 `box` 입니다. 좌표는 그림 왼쪽 위에서 쟀 0~1 비율이고, `where` 는 위치를 퍼센트로 줍니다: `x 12-32%, y 30-40%`, `(12%, 30%) -> (40%, 55%)`, `(12%, 30%)`. `views` 는 `{ frame, image, marks }` 목록입니다. 표시가 있는 그림마다 그림 전체에 모든 표시와 번호를 그린 것입니다(긴 변 1600 px 이하). 의견 메시지와 `inbox show` 는 표시마다 `표시 <n> (<그림>) <네모|동그라미|화살표|번호|글자> ["<글자>" ]<where>[: <의견>][ | 그림: <크롭>]` 한 줄을, 그림마다 `전체 그림 (<그림>, 표시 <n>, ...): <image>` 한 줄을 보이고, 경로는 기획안 폴더 아래입니다.
- verdict: 결정 보드는 `change` 와 `approve`, 보고 보드는 `ack` 만(의견과 표시는 선택, 답 없음). 다른 조합은 400 `bad_input` 입니다. 의견도 표시도 없는 `ack` 은 의견 이벤트를 쓰고 같은 호출에서 `closed` 이벤트 `{ by: "user", summary: null }` 를 쓰며 우편함 파일은 쓰지 않습니다. 전달할 것이 없으므로 그 의견의 `delivery` 는 `none` 입니다. 의견이나 표시가 있는 `ack` 은 의견 이벤트만 씁니다. 상태는 `theirs` 가 되고, 평소의 우편함과 대기 알림 경로로 라우팅·전달되며, 소유 세션이나 다음 세션이 `inbox close` 로 닫습니다.
- 열린 상태에서 같은 기능 + 제목으로 다시 올리면, 내용 hash가 같을 때 기존 기획안을 돌려주고 다르면 종료 코드 8입니다. `--new` 는 항상 새로 만듭니다.
- 의견의 `delivery` 는 계산값입니다: `none`(소유자 없음, 전달할 것 없음(의견도 표시도 없는 `ack`), 또는 우편함 쓰기 실패. 이벤트는 저장되고 서버가 한 번 재시도한 뒤 로그를 남김), `pending`(우편함 파일 있음), `delivered`.
- 전달 문구(우편함 파일의 `text`, `inbox wait` 도 같은 문구를 출력)는 `처리:` 줄로 끝납니다. `재요청` 이면 세션에 `inbox revise` 로 수정안을 올리라고 하고, 재요청은 승인이 아니니 확정하거나 작업을 시작하지 말라고 적습니다. `승인` 이나 `확인` 이면 `reply / revise / close` 를 나열합니다.
- 제품 키는 정규화한 `origin` remote(소문자 `host/path`), 기능 키는 `<제품 키>#<브랜치>`, 개수와 알림의 범위는 워크트리 경로입니다.

예전 버전은 제보를 `data/reports` 와 `data/issues` 에 두었습니다. 서버는 더 이상 읽지 않고, `uninstall` 은 나머지 `data` 와 똑같이 간직합니다.

`config.json`: `{ "v": 1, "port": 4387, "publicBase": "https://<machine>.<tailnet>.ts.net:4388" | null, "pcTailnetIps": [...], "owner": "<tailscale login>" | null, "baseline443": {...}, "mode": "trial" | "primary", "summary": { "enabled": true, "models": [...] }, "cacheLeadMinutes": 5, "progress": { "modelLines": true }, "episode": { "stallMinutes": 60 } }`. `server.json` 은 서버만 씁니다: `{ "v", "name", "port", "pid", "started", "version" }`. 설치는 쓰지 않습니다. `next.closeTab`(기본 true)은 닫기가 Orca 탭도 닫게 합니다. `false` 면 탭을 남깁니다.

라이브 대화: `<home>/data/live/<convId>/events.jsonl`. 턴, 도구 호출, 상태 변화마다 한 줄이라 페이지를 다시 열어도 같은 대화를 이어 갑니다.

팀은 자기 홈에 삽니다(Organization의 Org home 참고):
```
<org home>/                  비공개 로컬 git 저장소
  registry.json  policy.json  voice.md  AGENTS.md          (AGENTS.md: 1층, 모든 페르소나)
  office/chief/AGENTS.md                                   총괄 홈
  office/<consultantId>/AGENTS.md                          컨설턴트 홈
  office/survey/<id>.json                                  조사 보고(추적)
  office/startup.json                                      시작 흐름 상태(추적 안 함)
  office/owner/observe.json  office/owner/observe-state.json   조사 요약과 관찰 상태(추적 안 함)
  office/owner/sources.json                                주인의 화면 출처(추적 안 함)
  office/owner/profile.json                                총괄이 배운 주인의 선호(추적함)
  office/owner/routine.json  office/owner/duty.json  office/owner/weekplan.json   일과, 의무 표시, 주간 계획 기록(추적 안 함)
  <org>/AGENTS.md  <org>/goals.json                        2층과 목표
  <org>/<personaId>/AGENTS.md                              3층: 페르소나 홈이자 세션 cwd
  skills/<name>/SKILL.md  skills.json                      주인의 스킬, 스킬 경로와 프리셋(서버는 쓰지 않음)
  calendar.json
  ledger/work/<id>.json  ledger/events-<YYYY-MM>.jsonl  ledger/commands-<YYYY-MM>.jsonl
  drafts/<id>.json  dockets/<id>.json  proposals/<id>.json
  reminders/<key>.json     {key, at, org, from, speakable, card}
  sessions.jsonl           {sessionId, personaId, workId|docketId, at}
  topics/events.jsonl  telemetry/<YYYY-MM>.jsonl  imports/<org>.json
  improve/state.json  improve/cycles/<n>.json
  paused                   있으면 tick 없음
  .gitignore
```
git은 정의 파일(`registry.json`, `policy.json`, `voice.md`, 모든 `AGENTS.md`, `goals.json`, `improve/`)과 조사 보고(`office/survey/`), 주인 프로필(`office/owner/profile.json`)만 추적합니다. `.gitignore`에 기록 경로가 들어 있고, 커밋마다 경로를 명시합니다. `office/startup.json`과 추적하지 않는 `office/owner/` 파일도 들어 있습니다. 서버는 시작할 때마다 `.gitignore`를 최신으로 맞춥니다. 그래서 옛 버전이 만든 홈에서도 이 파일들이 무시됩니다. 주인이 넣은 줄은 그대로 둡니다. `source: "chief"`인 일정 항목은 주간 계획이 놓은 주인의 시간이고 `goalId`, `week`도 답니다.

헌장 층 파일마다 버전 표시가 있습니다. 새 앱의 버전이 더 높으면 파일을 새 글로 다시 쓰고, 옛 글은 git에 남습니다. 버전이 같으면 사실만 합칩니다. 서버는 조직이 시작될 때 한 번 이 점검을 합니다.

`config.json` 키 `live`에는 음성 페이지 설정이 들어갑니다: `vendor`, `openaiModel`(기본값 `gpt-live-1.1`), `openaiVoice`(기본값 `noeul`), `openaiBackendModel`, `geminiModel`(기본값 `gemini-4-live`). 음성 업체의 키는 `config.json`에 넣지 않습니다.

## HTTP API
서버는 `127.0.0.1:4387`. 모든 POST는 `content-type: application/json` 과 `x-inbox: 1` 이 필요합니다(없으면 403). 본문 제한 30 MiB(넘으면 413). `/api/*` 응답은 `cache-control: no-store`, 안 파일은 `public, max-age=31536000, immutable`.

| 메서드 | 경로 | 권한 | 응답 |
| --- | --- | --- | --- |
| GET | `/` | read | 대화 목록 페이지 |
| GET | `/s/<sid>`, `/boards` | read | 대화 페이지, 기획안 목록 페이지 |
| GET | `/p/<id>` | read | 기획안 페이지 |
| GET | `/web/<file>` | read | 정적 파일 |
| GET | `/sw.js` | read | 서비스 워커(`Service-Worker-Allowed: /`, `cache-control: no-cache`) |
| GET | `/files/<id>/revs/<n>/<path>`, `/files/<id>/crops/<file>` | read | 파일. 경로 탈출은 403 |
| GET | `/api/health` | read | `{ ok, name: 'omo-inbox', version, pid, port }` |
| GET | `/api/caps` | read | `{ access, open, targets }` |
| GET | `/api/proposals?product=&feature=&status=` | read | `{ items, facets, counts }` (counts는 거르지 않은 전체 `{ mine, theirs, closed, reports }`, `reports` = 열린 보고 보드) |
| GET | `/api/p/<id>?since=<seq>` | read | `{ proposal, summary, url, revs, events, draft }`. 첫 저장 전 `draft` 는 `{ v: 0 }` |
| POST | `/api/p/<id>/feedback` | feedback | `{ ok, seq, status, routed, delivery, draft }`. verdict는 `change`, `approve`, `ack`(데이터 구조 참고). 본문 `draftBase` 는 페이지가 보낸 초안 버전이고, `draft` 는 `cleared` 또는 `kept` |
| POST | `/api/p/<id>/shown` | feedback | 본문 `{ rev, source, proceedAt }` -> `{ ok, proceedAt }`. `source` 는 `display`(기본값이 있는 수정본 알림을 폰이 띄운 뒤 서비스 워커가 보냄) 또는 `page`(Review 페이지가 그린 기본값 줄이 화면에 칠해진 뒤 보냄)이고, `proceedAt` 은 그 알림이나 줄이 보여 준 시각입니다. 최신 수정본만 치고, 처음 확인이 이기며, 저장하는 진행 시각은 보여 준 시각과 규칙 시각 중 늦은 쪽입니다(보드 깨우기 참고) |
| POST | `/api/p/<id>/viewed` | feedback | `{ rev }` -> `{ ok, proceedAt, offer }`. Review 페이지를 오너가 마지막으로 본 시각을 `data/views.json` 에 남기고, 기본값을 보인 것으로 표시하지는 않습니다. `proceedAt` 은 최신 수정본의 보인 기본값에 저장된 진행 시각(없으면 null), `offer` 는 아직 보이지 않은 최신 수정본 기본값에 페이지가 그릴 시각(지금 + `nudge.vetoMin`, 없으면 null)입니다. 페이지가 열릴 때와 더 새 수정본이 올 때 보냅니다 |
| POST | `/api/p/<id>/draft` | feedback | 본문 `{ base, rev, comment, answers, answerTexts, marks: [{ rev, frame, x, y, w, h, comment }] }` → `{ v, at }`. `base` 가 저장된 `v` 와 다르면 409 `{ error: "conflict", draft }`. 답은 100개까지, id는 200자, 값은 1000자까지. `answerTexts` 도 같은 id에 글은 2000자까지 |
| GET | `/api/push/key` | read | `{ publicKey }` (VAPID, base64url) |
| POST | `/api/push/subscribe` | feedback | `{ ok }`, 이어서 그 브라우저에 환영 푸시 |
| POST | `/api/push/unsubscribe` | feedback | `{ ok }` |
| POST | `/api/open` | open | `{ ok, cmd }` |
| POST | `/api/proposals` | session | `{ summary, url, existing }` |
| POST | `/api/p/<id>/revise` | session | `{ summary, url }`. 본문 `default`(글, 200자까지)와 `kind` 는 진행 시각과 함께 기본값을 보입니다(보드 깨우기 참고). `autonomyAllowed` 가 거절하면 400 `owner_only` |
| POST | `/api/p/<id>/reply` | session | `{ summary }` |
| POST | `/api/p/<id>/close` | session | `{ summary }` |
| GET | `/api/here?cwd=&session=[&start=1][&idle=0\|1]` | session | `{ product, feature, mine, theirs, pending, waiting, notice, noticeKeys, footer }` |
| GET | `/api/reported?session=&since=<epoch ms>` | session | `{ board, reply }`: 그 세션이 `since` 이후에 한 가장 최근의 submit 또는 revise 시각과 reply 시각(ISO), 없으면 각각 `null`; `session` 이나 `since` 가 없으면 400 |
| POST | `/api/bye` | session | `{session, closed?}` -> `{ ok }`; `closed: true` 면 그 대화의 열린 항목을 `session-closed` 로 닫음 |
| POST | `/api/shutdown` | session | `{ ok }`, 이후 종료 |
| POST | `/api/threads/<sid>/items` | session | `{kind, policy, dedupeKey, raw, meta}` -> `{item, created, summaryRequest\|null, summaryConfig}` |
| POST | `/api/items/<itemId>/summary` | session | `{text, model, simpler, followup?}` -> `{ok, summary}`. 잘못된 요약이면 휴리스틱 요약을 두고 `{ok: false}`. `followup: true` 는 다시 정리한 요약입니다(다시 정리 참고) |
| POST | `/api/items/<itemId>/close` | session | `{reason, resolvedBy}` |
| POST | `/api/threads/<sid>/activity` | session | `{source, cause}`. `cause` 는 `owner`(기본) 나 `system` |
| POST | `/api/items/<itemId>/state` | session | `{state: "waiting"\|"resumed", reasons(10개까지, 각 40자까지), boards(5개까지 `{id, title 80자까지, url}`, url은 http(s))}` -> `{ok}`. 그 밖은 400 |
| POST | `/api/threads/<sid>/cache` | session | `{warmUntil, ttlSec}` |
| POST | `/api/threads/<sid>/meta` | session | `{title?, ended?, sessionFile?, ...meta}` |
| POST | `/api/items/<itemId>/answer` | feedback | `{answers?, text?, comment?, choice?, feedbackText?}` -> `{ok, deliveryId}`; 409 `{error: "closed", reason}`; 400 `question_incomplete` / `invalid_answer` |
| POST | `/api/threads/<sid>/message` | feedback | `{text}`. 자유 메시지. 열린 항목이 없으면 새 `turn` 항목에 붙음 |
| POST | `/api/items/<itemId>/explain` | feedback | `{ok}`. 세션이 살아 있지 않으면 409 |
| POST | `/api/items/<itemId>/delivered` | session | `{deliveryId, how, detail}`. how `control` 은 세션 제어 파일 확인, `dropped` 는 detail `item closed` 또는 `stale` |
| POST | `/api/threads/<sid>/read` | feedback | `{seq}` |
| POST | `/api/notices` | session | v1 공지(다른 확장의 공지 참고). 400은 `details` 포함 |
| GET | `/api/threads?status=` | read | `{items: rows, counts: {needsYou, working, ended, hidden}, reviews: {mine}}`. 줄에는 `live`, `off`, `hidden` 이 붙고 숨긴 대화도 `hidden: true` 로 들어 있음(`inbox threads --json` 도 같음). `needsYou` 는 숨긴 대화를 세지 않음 |
| GET | `/api/brief` | read | `{at, parts: [{key: "sessions"\|"decisions"\|"deferred", title, line, items: [{text, href, product, deferId?}], more}], text}`(브리핑 참고) |
| POST | `/api/threads/<sid>/deferred` | session | `{text}` -> `{ok, deferId}`. 400 `bad_input` |
| POST | `/api/deferred/<deferId>/done` | feedback | `{by?}`(`owner` 가 기본, 또는 `session`) -> `{ok}`, 이미 닫힌 것도 같음. 다른 `by` 는 400 `bad_input`, 404 `not_found` |
| POST | `/api/threads/<sid>/hide` | feedback | `{hidden: boolean}` -> `{ok, hidden}`. 400 `bad_input`, 404 `not_found` |
| GET | `/api/threads/<sid>/followup` | read | `{rewrite, autoProceed}`, 각각 `{on: boolean, source: "session"\|"policy", policy: boolean}`(`policy` 는 조직 정책의 값, 다시 정리의 스위치 참고) |
| POST | `/api/threads/<sid>/followup` | feedback 또는 session | `{rewrite?, autoProceed?}`, 각각 `true`, `false`, `null`(정책으로 되돌림) -> GET과 같은 모양. 400 `bad_input` |
| POST | `/api/threads/<sid>/reopen` | reopen | `{}` -> `{ok, via: "orca"\|"wt"\|"sink", already?}`. 409 `{error: "live"\|"cwd_missing"\|"no_session"}`, 503 `no_launcher`, 502 `launch_failed`, 404 `not_found`, `_notices` 대화는 400 |
| POST | `/api/items/<itemId>/action` | reopen | `{action, confirm?}` -> `{ok, via: "message"\|"session"\|"offline"\|"orca"\|"wt"\|"sink", deliveryId?, off?, session?}`. 404 `not_found`, 400 `bad_input`(없는 행동 id), 409 `{error: "closed", reason}`, `busy`, `off`, `confirm_required` `{warnings}`, `stale` `{next}`, `plan_missing`, `cwd_missing`, 503 `no_launcher`, 502 `launch_failed`, 403 `forbidden` |
| POST | `/api/threads/<sid>/actions` | session | `{producer, actions}` -> `{ok}`. 400 `bad_input` 와 `details` |
| GET | `/api/threads/<sid>?since=` | read | `{thread, items: [item + status + summary + answers], events}`. 진행 항목은 `raw.text` 없이 옴 |
| GET | `/api/threads/<sid>/episodes/<key>` | read | 차례대로 `{request, lines: [{id, at, text, headline}], final: {id, at, text} \| null}`. 마지막 메시지와 같은 마지막 줄은 다시 넣지 않음 |
| GET | `/api/items/<itemId>` | read | 상태와 전달된 deliveryId를 담은 항목 |
| GET | `/live`, `/org` | read | 라이브 페이지, 팀 페이지 |
| GET | `/api/org/state` | read | `{exists, paused, policy, orgs, personas, personaSessions, counts, openProposals, oldestWaitMs, waiting, startup, owner, modelOptions, inputVendors, liveModels, chief}`: `startup`은 `null` 또는 `{stage, held, epoch, since, round, consultantId, proposalId, surveyId, observedAt}`; 팀마다 `goals`, `usedUsd`, `budgetLevel`, 페르소나마다 `usedUsd`, `budgetLevel`, `running`, `memoryReady`; `owner`는 `{routine: {known, at, lines, quiet, channels}, now, day, sources, profile, week}`: `now`는 `active`, `quiet`, `other`, `unknown`, `sources`는 `{id, kind, state, reason}`, `week`는 이번 주 배치와 못 놓은 것; `modelOptions`는 `{models, thinkingLevels}`로 페르소나와 브라우저 음성 모델의 선택지; `inputVendors`는 지금 카드 음성 입력에 쓸 수 있는 업체; `liveModels`는 유료 업체의 모델 `{"openai-live": {model, backend}, "gemini-live": {model}}`. 개수 표는 들어 있지 않음; `chief`는 활성 총괄이 없으면 `null`, 있으면 `{open: [{id, kind, state, createdAt, launchedAt, intent, progress}], recent: [{id, intent, state, reason, at}]}`: `open`은 총괄의 대기 중이거나 실행 중인 도켓 전부를 오래된 순으로(`intent`는 요청일 때만, `progress`는 마지막 진행 줄 `{n, text, at}` 또는 `null`), `recent`는 지난 30분 안에 닫힌 요청(`answered` 또는 `unanswered`, 답 없음이면 `reason`이 `silent`, `overdue`, `ended`, 아니면 `null`)을 최신순으로 최대 5개 |
| GET | `/api/org/skills` | read | `{defaults, skills: [{name, description, source, presets}], presets: [{id, name, for, source, skills}], problems: [{code, path}], mine}`: `defaults`는 프리셋이 없을 때 종류마다 받는 프리셋, `mine`은 `?session=<sid>` 또는 `?persona=<id>`의 페르소나가 가진 스킬, 없으면 `null` |
| GET | `/api/org/sessions` | read | `{at, sessions, worktrees}`: `/ops`의 세션을 최신순으로, 각각 `{sessionId, name, personaId, personaName, org, orgName, launchedAt, workId, docketId, docketKind, title, status, via, cwd, children, worktrees}`; `via`는 세션을 띄운 방식(`orca`, `hc`(`orca+hc`도 `hc`이고 그 Orca 탭은 비추기만 함), `herdr`, `headless`, Windows Terminal 탭이면 `wt`)이고 그 기록 이전의 세션은 `null`; `status`는 `running`, `waiting`, `stopped`, `done`이고 일이나 안건 기록이 없으면 `null`; `children`은 작업 트리 `[{taskId, sessionId, title, status, cwd, children, worktrees}]`(`status`는 작업 기록에서 같은 값으로)이고, 작업 저장소를 읽지 못하면 `null`; 세션과 하위 작업의 `worktrees`는 `[{path, via}]`이고 `via`는 `cwd` 또는 `edit`; 기록을 읽지 못하면 `name`과 `cwd`는 `null`. 작업트리는 `{path, repo, branch, main, url, sessions}`이고 `<agentDir>/git/<host>/<owner>/<repo>` 아래 checkout, 조직 홈 밖에서 세션이나 하위 작업의 폴더를 담은 저장소, 그들에 대해 `git worktree list`가 알려 주는 모든 작업트리입니다. `url`은 브랜치의 GitHub 페이지이고, GitHub `origin`이 없으면 `null` |
| GET | `/api/org/work` | read | 서버 순위 순서의 `{items}`; `?state=`, `?org=`, `?assignee=`로 거름 |
| GET | `/api/org/work/<id>` | read | 작업 항목 하나; `?session=<sid>`이면 그 기록의 세션에만 답하고 아니면 403 |
| GET | `/api/org/dockets/<id>` | read | 도켓; `?session=<sid>`는 위와 같음 |
| GET | `/api/org/topics` | read | 주제 트리 |
| GET | `/api/org/digest` | read | 다이제스트 `{items}`; `?limit=` |
| GET | `/api/org/proposals` | read | `{items}`; `?state=`, `?org=`, `?workId=`, `?family=`로 거름 |
| GET | `/api/org/calendar` | read | `{items, conflicts}`; `?from=`, `?to=`; 항목에 `source: "chief"`, `goalId`, `week`가 있을 수 있음 |
| GET | `/api/org/export` | read | 다른 PC용 바쁜 시간대와 개수(`export.titles`가 true일 때만 제목) |
| GET | `/api/org/metrics` | read | 지표; `?from=`, `?to=`는 epoch ms |
| GET | `/api/org/cycles` | read | 개선 주기 `{items}` |
| GET | `/api/live/conversation/<id>` | feedback | 이어 가기용 대화 이벤트와 `inquiries`(이미 전달한 총괄의 답, 각각 `told` 포함, 그 뒤에 아직 열린 요청을 `/api/live/inquiries`와 같은 모양으로) |
| POST | `/api/org/cmd` | feedback | `{commandId, sessionId?, owner?, verb, args, confirm?}` -> `{ok: true, result}` or `{ok: false, code, message}`, 거절된 week place에는 `index`, 거절된 조직안에는 `path`가 더 붙습니다. 확정된 세션 메시지는 서버가 한 번 보내며 결과에 `delivered`가 들어 있습니다. 시작 흐름 동사: `survey.report {report}` -> `{surveyId}`, `consultant.hire {name, mission?}` -> `{personaId}`, `plan.propose {plan}` -> `{proposalId, revision}`, `team.add {name, head: {name, id?, mission?, model?, thinking?, budget?}, id?, finalGoals?, budget?}` -> `{orgId, headId}`, `team.rename {org, name}` -> `{orgId}`, `team.remove {org}` -> `{orgId, headId}`, `startup.resume {}` -> `{epoch}`. 조직안의 `proposal.answer`는 표시된 `cardEpoch`의 확인 토큰이 필요합니다 주인 동사: `owner.learn {preferences?, corrections?}`(총괄) -> `{changed, added, skipped}`, `owner.forget {list, text}`(주인) -> `{removed}`, `week.place {week, placements: [{org, goalId, start, end}]}`(실행 중인 weekplan 도켓이 있는 총괄, 또는 시스템) -> `{week, placements, minutes, unplaced}`; 거부된 `week.place`에는 `index`가 있음. `goal.set`은 주간 목표에 `ownerMinutes`, `channel`을 받고, `policy.set`은 `nudge.quiet`, `owner.minutesPerDay`, `owner.slotMinutes`를 받음. 요청 동사: `inquiry.open {convId, intent, talk}`(주인) -> `{docketId, state, existing}`, 거부 코드 `bad_inquiry`, `no_chief`, `paused`, `chief_budget`, `inquiry_limit`; `inquiry.answer {docketId, text}`(그 도켓을 위해 띄운 세션의 총괄만) -> `{docketId, state: "done"}`, 거부 코드 `not_found`, `bad_answer`(비었거나 8000자 초과), `bad_state`; `inquiry.progress {docketId, text}`(그 도켓을 위해 띄운 세션의 총괄만, 도켓이 실행 중일 때) -> `{docketId, n}`, 거부 코드 `not_found`, `bad_progress`(앞뒤 공백을 빼면 비었거나 120자 초과, 또는 제어 문자나 줄·문단 구분자가 있음), `bad_state`이며 최근 5줄만 남음; `inquiry.expire {docketId, reason}`(시스템; `reason`은 `silent` 또는 `overdue`, 아니면 `bad_inquiry`) -> `{docketId, state: "failed"}`, 열려 있지 않으면 `bad_state`; `inquiry.heard {docketId, state, speak?}`(주인; `state`는 페이지가 가진 `answered` 또는 `unanswered`) -> `{docketId, toldAt, speak}`: 도켓이 이미 벗어난 상태면 아무것도 바꾸지 않고 `stale: true`를 더하며, `speak: true`는 상태마다 한 번 목소리만 예약하고 `toldAt`은 건드리지 않음; `not_found`, 올바른 `state`가 없으면 `bad_inquiry`, 아직 열려 있으면 `bad_state`; `inquiry.noticed {docketId}`(시스템) -> `{docketId}`, `not_found` |
| POST | `/api/org/confirm` | feedback | `{subject: {type, id}, revision, choice}` -> `{token, expiresAt}`; 세션 id가 있으면 거부 |
| POST | `/api/live/vendor` | feedback | `{convId}` -> `{vendor, limits, fallback}` (선택만 알려 주며 업체에 연결하지 않음; `fallback`은 `{from, reason}` 또는 `null`) |
| POST | `/api/live/session` | feedback | `{convId, vendor, sdp?}`: openai-live는 answer SDP, gemini-live는 `token`, `wsUrl`, `setup`을 받습니다; 현재 선택이 아닌 업체는 `vendor_changed`로 거부하고, 유료 업체는 그 대화에 대해 최근 90초 안에 `/api/live/watch`가 호출되지 않았으면 `no_watch`로 거부합니다 |
| POST | `/api/live/inquiries` | feedback | `{convId, known?}` -> `{items}`: 이 대화에서 아직 듣지 않은 총괄의 답과 열린 요청 중 `known`(페이지가 이미 가진 항목의 키)에 없는 것. 답은 `{id, key: "<id>:<state>", state: "answered"\|"unanswered", intent, say, card, turnId: "chief-<id>-<state>"}`, 열린 요청은 `{id, key: "<id>:<state>:<n>", state: "queued"\|"launched", intent, createdAt, launchedAt, progress, card}`이며 `n`은 마지막 진행 줄의 번호(없으면 0)입니다. 카드마다 `inquiry: <id>`가 있습니다. 없으면 25초까지 잡아 두었다가 `{items: []}`로 답하고, 넘기기, 진행 줄, 답, 점검이 오면 일찍 답합니다. 페이지는 열릴 때부터 하나를 열어 두고, 받은 답과 답 없음 항목은 `/api/org/cmd`의 `inquiry.heard`로 확인합니다. 열린 요청은 확인하지 않습니다 |
| POST | `/api/live/tool` | feedback | `{convId, id, name, args}` -> 도구 결과 |
| POST | `/api/live/turns` | feedback | `{convId, turnId, role, via, text, final}` -> `{seq, vendorAllowed}` |
| POST | `/api/live/turn` | feedback | `{convId, turnId, text}` -> 답; 같은 `turnId`는 저장된 답을 받고 아무것도 두 번 실행하지 않음 |
| POST | `/api/live/greet` | feedback | `{convId}` -> `{say}`: 총괄의 인사이며 비서 턴으로 기록됨; 최근 10분 안에 턴이 있던 대화는 `say`가 `말씀하세요.` |
| POST | `/api/live/watch` | feedback | `{convId, vendor}` -> `{vendorAllowed}`, 허용 목록이 바뀔 때까지 열어 두고, 아니면 25초 뒤 답합니다. 화면은 `/api/live/session`보다 먼저 이 요청을 열고, 업체가 도는 동안 하나를 열어 둡니다. 서버는 이 호출로 유료 세션의 사용 시간을 잽니다 |
| POST | `/api/live/end` | feedback | `{convId}` -> `{ok, ended}`: 그 대화의 음성 세션 사용 시간 측정을 끝냅니다. 팀이 없어도 동작합니다 |

항목과 그 보기에는 `next`(계약 형태 또는 null)가 붙습니다. 내 차례 줄과 행동 가능한 닫힌 마지막 메시지가 있는 끝남 줄에는 `next: {state, label}` 또는 null이 붙습니다. 대화 보기에는 `handoff`(`{to, via, status, slug, at}` 또는 null)와 `actions`(제공자 행동)가 더해집니다. `/api/here` 는 세션의 상시 감시 수 `watch=<n>` 을 받습니다.

`waiting` 은 부른 세션의 열린 결정 보드 중 소유자 답을 기다리는 것을 나열합니다. 상태가 `mine` 이거나, `theirs` 인데 마지막 의견이 아직 전달되지 않은(delivery `pending`) 보드입니다. 항목은 `{ id, title, url, status, since, seq }` 이고, `since` 는 보드의 마지막 제출, 수정, 의견 이벤트 시각입니다(세션 답장은 바꾸지 않습니다). `seq` 는 `theirs` 일 때 마지막 의견의 seq, 아니면 `null` 입니다. 보고 보드, 소유자 없는 보드, 다른 세션의 보드는 나오지 않고, `session` 이 없으면 `[]` 입니다.

`idle=1` 은 세션이 쉬고 있다고, `idle=0` 은 바쁘다고 서버에 알립니다. 멈춤 감시(알림 참고)는 쉬는 시간만 셉니다. `start=1` 없이 `/api/here` 를 읽으면 살아 있음 표시 말고는 아무 영향이 없습니다.

중복 막기: `dedupeKey` 가 `line:`, `turn:`, `episode:` 로 시작하는 항목 등록은 상태와 상관없이 기존 항목을 `created: false` 로 돌려줍니다. 공지를 비롯한 다른 키는 열린 항목만 맞춥니다.

오류: `not_found` 404, `closed` 409, `duplicate` 409 `{ error, id, url }`, `bad_rev` / `bad_input` 400, `invalid_board` 400(`details` 포함), 권한 없음 403 `{ error: 'forbidden' }`, `/api/open` URL이 30000자를 넘으면 413 `{ error: 'too_long' }`, Aside 실행 파일이 없으면 `/api/open` 은 404 `{ error: "not_installed" }`.

`/api/open` 대상은 `web/targets.json`(ChatGPT, Claude, Claude 앱, Aside, 복사)에서 옵니다. PC 전용 대상은 `open` 권한이 필요합니다. Aside는 `--single-argument` 로 보드 URL을 받고, 나머지는 `rundll32 url.dll,FileProtocolHandler` 로 엽니다.

질문에 대한 답은 질문과 맞춰 봅니다. 비어 있지 않은 의견은 `comment-submitted`, 아니면 질문 하나 이상에 답해야 하고(아니면 400 `question_incomplete`), 라벨은 선택지 라벨과 정확히 같아야 하며 하나만 고르는 질문에는 하나만 됩니다(아니면 400 `invalid_answer`). 60초가 지나도 `delivered` 가 없는 답은 `deliveryUnconfirmed: true` 로 알립니다.

포트가 이미 잡혀 있으면 `node src/server.mjs` 는 스레드를 읽기 전에 끝납니다. 쥔 쪽이 omo-inbox 서버이면(`server.json` 이 그 포트의 살아 있는 pid를 가리키거나, `server-bound.json` 이나 잠금이 자기나 자기 실행기가 아닌, 아직 시작 중인 서버를 가리키거나, 포트가 `/api/health` 에 omo-inbox로 답함) 0으로, 아니면 `port <port> is held by another process` 를 남기고 3으로 끝납니다.

## 접근 권한
요청마다 `local`, `pc`, `tailnet`, `reject` 중 하나로 분류합니다.

1. 원격 주소가 루프백이 아니면 reject.
2. `tailscale-funnel-request` 헤더가 있으면 reject.
3. `x-forwarded-for` 가 없을 때 Host가 `127.0.0.1` 또는 `localhost` 면 local, 아니면 reject.
4. 첫 XFF 항목이 `pcTailnetIps` 에 있으면 pc (tailscaled가 자기 PC 트래픽에는 신원 헤더를 빼먹을 수 있어 신원보다 먼저 확인).
5. `tailscale-user-login` 이 없거나 `owner` 와 다르면 reject, 아니면 tailnet.

| 권한 | 허용 |
| --- | --- |
| read, feedback | local, pc, tailnet |
| open | local, pc |
| reopen | local, pc, tailnet |
| session | local |

그래서 tailnet의 휴대폰은 읽고 의견을 보낼 수 있지만, 세션처럼 제출하거나 항목을 올리거나 닫거나 PC에서 프로그램을 띄울 수는 없습니다. 예외는 `POST /api/threads/<sid>/reopen` 이고, 그 대화에 저장된 세션 하나만 다시 엽니다.

팀과 라이브 경로. `config.owner`가 없으면 `/live`, `/org`, `/api/org/*`, `/api/live/*`는 모두 local에만 열립니다(pc와 tailnet은 거부). owner가 있으면 GET은 `read`, `/api/live/*`는 `feedback`, `POST /api/org/cmd`는 `feedback`이고 행위자는 서버가 정합니다: local이 아닌 요청은 주인; `sessionId`가 작업 항목이나 도켓에 속한 local 요청은 그 페르소나; 대응하지 않는 `sessionId`에 `owner: true`가 없는 local 요청은 `unknown_actor`로 거부; `sessionId` 없는 local 요청은 주인. 행위자 종류 `system`은 HTTP로 절대 받지 않습니다. `POST /api/org/confirm`은 `feedback`이고 세션 id가 실린 요청은 거부합니다. 명령은 같은 대상, 리비전, 선택에 묶이고 쓰지 않았고 만료되지 않은(2분) 확인 토큰으로만 `tap: true`를 얻습니다. 요청 본문의 `tap` 필드는 버립니다.

## 세션 깨우기와 수집
### 수집

확장(`extension/omo-inbox.ts` 와 `extension/inbox/*.ts`)은 루트 대화형 세션에서만 모읍니다. `before_agent_start` 는 등록하지 않습니다.

- 질문: `ask-user:asked` 가 `question` 항목을 만들고, `ask-user:closed` 가 `answered-phone`, `answered-terminal`, `timed-out`, `cancelled` 로 닫습니다.
- 권한: 실행 중에 뜬 `Permission required:` 선택이 `permission` 항목을 만듭니다.
- 에피소드: 열린 에피소드가 없을 때의 에이전트 시작이 하나를 엽니다. 열린 동안의 에이전트 시작은 모두 그 에피소드를 늘립니다(작업 깨우기, goal 이어가기, 폰 답장, 답, 보드 의견, 터미널 입력). 소유자가 일으킨 시작은 끼어들기 수만 늘립니다. 마지막 메시지 뒤의 다음 시작은 새 에피소드를 엽니다.
- 줄: 글이 있는 어시스턴트 메시지마다 `progress` 줄을 보냅니다. 중복 키 `line:<sid>:m<메시지 시각>`, 원문 8192자까지. 모으는 메시지 글(줄, 마지막 메시지, 요청)에서는 코드 펜스 밖의 omo-health `<omo-budget>` 블록을 뺍니다. health 데몬이 읽는 것이지 폰에 보일 글이 아닙니다.
- 다시 깨어날지: 턴 끝에서 질문이나 대화 상자가 열려 있거나, `omo-inbox` 가 아닌 깨우기 출처가 세어지거나, 모니터가 돌거나, 보류가 걸려 있거나(자기 `omo-inbox` 보류도 셈), 이어가기가 예약돼 있거나(`goal_continuation_timer_state` `armed`), 복원된 지 60초가 안 됐으면 세션이 다시 깨어납니다. 터미널 백그라운드 세션과 모니터는 에피소드가 열린 뒤 시작했고 persistent나 paused가 아닐 때만 셉니다. 깨우기 수는 수준 상태라 턴 끝과 reload를 지나도 남습니다.
- 닫기: 다시 깨어날 턴 끝은 줄만 더합니다. 아니면 에피소드가 닫히고 이 순서로 봅니다. 내가 멈춤 -> 조용한 `turn`, 이번 실행에서 goal 막힘 -> `blocked`(실행 전부터 막혀 있던 goal은 이후 작업을 닫지 않음), goal 끝남(이 에피소드의 `update_goal` 완료 포함) -> `done`, goal이 아직 활성 -> 멈춘 것으로 표시한 `turn`, 나머지 -> 나를 기다리는 `turn`. 마지막 메시지의 중복 키는 `episode:<sid>:<여는 시각>:<닫힌 이유>:m<마지막 시각>`, 원문은 `{final, request, lastRequest, goal?}`.
- 뒤집기: 에피소드가 열린 채 쉬는 동안 깨어날 이유를 없애는 신호가 오면 10초 타이머를 겁니다. 타이머가 울릴 때도 쉬고 있고 깨울 것이 없으면 에피소드를 닫습니다(활성 goal이면 멈춤).
- goal: 에피소드 안의 `update_goal` blocked나 complete는 턴 끝에 에피소드를 닫습니다(닫기 대기). 에피소드 밖이거나 goal 파일이 바뀌면 예전처럼 `blocked` 나 `done` 을 만듭니다.
- 다시 열기: 줄이 아직 없는 에피소드를 연 시작인데 세션의 가장 최근 에피소드 항목이 멈춘 마지막 메시지이거나 아직 푸시하지 않은 마지막 메시지이면, 서버가 새로 시작하지 않고 같은 키로 그 에피소드를 이어 갑니다.
- 소유자 원인: 폰 전달, 질문 답, 보드 의견은 다음 에이전트 시작을 한 번, 30분까지 소유자 원인으로 표시합니다. 터미널 입력도 소유자 원인입니다. 나머지 시작은 `system` 입니다.
- 복원: 세션이 시작할 때마다(시작, 이어 열기, reload) 확장이 대화의 `meta.episode` 가 있는 가장 최근 항목을 읽어 마지막 메시지가 없는 에피소드를 이어 가고, 60초 동안은 깨어날 것으로 칩니다.
- 기록: 판정마다 `extension.log` 에 `capture: <verdict> <reasons>` 를 남깁니다.
- 턴 항목의 중복 키는 `turn:<sid>:m<마지막 어시스턴트 답의 보낸 시각>` 이라 확장 사본이 바뀌어도 같습니다. 2.5초 대기 안에 `/reload` 가 오면 예전 사본의 분류가 사라지므로, reload 로 시작한 새 사본이 세션 기록을 읽어 끝난 어시스턴트 답으로 끝나 있고 그 뒤 대화에 항목이 없으면 그 답을 한 번 분류합니다.
- 활동: 터미널 입력과 에이전트 시작을 `cause` 와 함께 보내고, 이것이 지난 턴 항목을 닫습니다.
- 대화 정보(cwd, 세션 파일, 세션 이름, 첫 요청과 마지막 요청, 모델)는 처음 보낼 때와 세션 시작 때 보냅니다.
- 프롬프트 캐시: 어시스턴트 메시지가 시작될 때마다 모델의 캐시 수명으로 따뜻한 시각을 옮기고, 30초 넘게 움직이면 보냅니다.

### 답 전달

- 질문 다리가 세션의 질문 화면을 감쌉니다. 폰 답은 기다리는 질문을 풀고 터미널 화면을 닫습니다. 터미널 답이 먼저 오면 그쪽이 이깁니다. `/reload` 뒤에는 기다림이 사라지므로 항목에 `리로드 후에는 터미널에서 답해 주세요` 가 나옵니다. 이 연결점이 없는 런타임은 터미널 전용(`터미널에서 답해 주세요`)이 됩니다.
- 닫힌 질문에 늦게 온 폰 답은 다른 곳에서 답했으면 버리고, 아니면 `[omo-inbox] 폰에서 늦게 온 답 (질문 "<header>"): <answer>` 로 한 번 보냅니다.
- 권한 답은 `Allow once`, `Deny`, `Deny with feedback` 로 바뀝니다(의견 글은 이어지는 의견 입력에 답함). 닫힌 대화 상자는 `refused` 로 확인합니다.
- 3초마다, 그리고 상태를 갱신할 때마다 확장은 `<home>/mailbox/<session>/` 을 비우고, 각 전달 id를 먼저 `<home>/ledger/` 에 기록한 뒤 `/api/items/<itemId>/delivered` 로 확인합니다. turn, blocked, done, notice 항목에 대한 답장과 자유 메시지는 세션이 쉬고 있으면 후속 메시지로, 실행 중이면 현재 턴 epoch와 함께 steer로 넣습니다(`admitExternalMessage`, 없으면 `sendUserMessage`). `turn_conflict` 나 보류된 초안은 파일을 다음 주기로 넘깁니다. 질문 답은 steer로 넣지 않습니다. 원장에 이미 있는 전달 id는 파일을 지우기 전에 기록된 how로 다시 확인합니다. `explain` 은 요약을 더 쉬운 말로 다시 만듭니다.
- 다시 열기. `POST /api/threads/<sid>/reopen` 은 꺼진 세션을 다시 엽니다. 명령은 PC에서 thread.json으로 만든 정해진 실행 명령뿐입니다. 대상은 저장된 `sessionFile` 이 안전한 경로이고 있는 `.jsonl` 이면 그 파일, 아니면 sid입니다. 세션 폴더는 안전한 절대 경로이고 실제로 있어야 합니다. `orca.exe worktree list --json` 이 그 폴더를 나열하면 Orca 터미널 탭을 엽니다(`orca.exe terminal create --worktree path:<folder> --title <title> --command 'omo --session "<target>"' --focus --json`). 아니거나 Orca가 오류로 끝나면 Windows Terminal 창을 엽니다(`wt.exe -w -1 new-tab -d <folder> --title <title> <omo> --session <target>`). Orca가 시간 안에 답하지 않거나 알아볼 수 없는 답을 주면 Windows Terminal로 넘어가지 않고 멈춥니다(`launch_failed`). Orca가 이미 탭을 열었을 수 있기 때문입니다. 프로세스는 인자 목록으로 띄우고 셸은 쓰지 않습니다. 같은 세션을 60초 안에 다시 열면 아무것도 띄우지 않고 `already: true` 로 답합니다. 답장은 우편함에 남았다가 세션이 붙으면 전달됩니다. `INBOX_REOPEN_SINK=<file>` 은 띄우는 대신 계획한 시도를 JSON 한 줄로 씁니다(테스트와 QA).

### 보드 깨우기

시각 보드에 대해서는 확장이 omo-desk의 동작을 그대로 지킵니다. 하위 세션이나 task member 세션에서는 아무것도 하지 않습니다. 일반 세션에서는:

- 3초마다 `<home>/mailbox/<session>/*.json` 의 보드 의견을 읽습니다. 기획안이 아직 `theirs` 이거나 서버에 닿지 않으면 문구를 턴을 시작하는 후속 메시지로 전달하고 파일을 지웁니다. 메모리의 집합이 중복 전달을 막습니다.
- 30초마다, 세션 시작 때, 전달 직후에 `/api/here` 를 부릅니다. 하단 표시줄에 `🙋 {mine} 🤖 {theirs}` 가 나오고, 0인 쪽은 뺍니다. 서버가 답하지 않으면 `Inbox 서버 꺼짐` 을 보이고 120초에 한 번까지 `inbox server start` 를 실행합니다. 다만 `server.json` 이 가리키는 포트가 아직 연결을 받으면 그 서버는 느릴 뿐 꺼진 것이 아니므로 띄우지 않습니다. `server.json` 의 pid가 없어졌어도 같습니다(새 서버는 그 포트를 잡지 못함). 이때 `ensure: server pid <pid> still holds port <port>; not starting another` 나 `ensure: port <port> still accepts connections (server pid <pid> is gone); not starting another` 를 남깁니다. 실제로 띄울 때는 `ensure: no server answers or is starting; running inbox server start` 를 남깁니다. 설치가 `<home>/setup.lock` 을 잡고 있을 때(pid가 살아 있고 10분이 안 됨)도 띄우지 않습니다. 설치가 직접 서버를 시작합니다. `<home>/server-start.lock` 이 아직 시작 중인 서버를 가리킬 때(서버 시작 참고)도 띄우지 않고 `ensure: server pid <pid> is starting (<s> s); not starting another` 를 남깁니다.
- 알림: 이 워크트리에서 기다리는 의견 중 소유 세션이 살아 있지 않은 것(90초 동안 `/api/here` 호출 없음, 종료, 하위 세션, id 없음)은 세션마다 한 번 알립니다. 재개된 세션은 시작할 때 자기에게 온 답 안 한 의견을 다시 안내받습니다.
- 종료 때 `/api/bye` 를 불러 소유자가 바로 떠난 것으로 셉니다. 종료 이유가 `reload` 가 아니면 `closed: true` 를 함께 보냅니다. 그냥 bye(`/reload`)는 세션을 90초 동안 살아 있는 것으로 둡니다. 서버는 세션마다 마지막 `/api/here` 시각을 `<home>/data/live.json` 에 두고, 시작할 때 90초가 안 된 것을 되살립니다. 확장은 30초마다 `/api/here` 를 부르니, 살아 있는 대화가 끝남이나 `세션 꺼짐` 으로 깜빡이지 않습니다.
- 기다리는 보드: `/api/here` 갱신이 성공할 때마다 답 시간 안의 `waiting` 보드를 senpi에 깨우기 출처 `omo-inbox` 로 알리고(`wake_source_state` `{ source: "omo-inbox", activeCount }`, 보류보다 먼저 보냄) goal 이어가기를 보류합니다(`continuation_hold_state` `{ source: "omo-inbox", active }`). 이게 없으면 goal이 바로 다시 재촉하고, 에이전트는 보드를 질문 도구로 한 번 더 묻는데 보드 답으로는 그 질문이 풀리지 않습니다. senpi는 `source`/`activeCount` 와 `active` 만 읽습니다.
- 해제(보류 false, 그다음 개수 0)는 남은 보드가 없을 때와 종료 때 일어납니다. 서버에 닿지 않는 동안에는 마지막으로 받은 waiting 목록을 매 주기 로컬 시계로 다시 따집니다. 답 시간 안의 보드는 계속 세고, 지난 보드는 해제합니다.
- 답 시간은 senpi의 `askUser.timeoutMinutes`(기본 30)이고 1-120분으로 제한합니다. `since`, 곧 보드의 마지막 제출, 수정, 의견 이벤트부터 재며 세션 답장은 치지 않습니다. 질문 도구의 유휴 타이머와 달리 페이지를 봐도 다시 시작하지 않습니다. 읽을 수 없는 `since` 는 지난 것으로 칩니다. 상태가 `theirs` 인 보드는 항상 셉니다.
- 도구 실행이 끝날 때마다 갱신도 합니다(한 번에 하나, 진행 중에 요청이 오면 한 번 더). 그래서 턴 중에 제출한 보드도 턴이 끝나기 전에 셉니다.
- 무응답: 보여 준 기본값이 없는 `mine` 보드가 답 시간을 넘기면 세지 않고, 세션은 턴을 시작하는 후속 메시지 `[omo-inbox] 답이 없습니다: <title> (<id>), <n>분` 을 보드와 마지막 이벤트 시각마다 한 번 받습니다. 메시지는 아직 진행하지 말라고 합니다. 되돌릴 수 있고 권장안이 있으면 결론부터 다시 정리해 `inbox revise <id> <boardDir> --default "<글>" --kind <종류>` 로 기본값을 보이고, 아니면 멈춰 기다립니다. 세션 시작이나 reload 때 이미 답 시간이 지난 보드는 알리지 않습니다.
- 보여 준 기본값: `--default` 와 `--kind` 를 붙인 revise는 `revised` 이벤트에 `default: { text, kind }` 를 남깁니다. `src/followup.mjs` 의 `autonomyAllowed({ kind, text })` 가 통과하지 않으면 400 `owner_only` 로 거절합니다(CLI는 `이 결정은 오너만 정합니다: 기본값 없이 답을 기다리세요` 를 출력하고 2로 끝남). 통과 조건은 종류가 `plain`(기본값이 밝힐 수 있는 유일한 종류)이고 불러온 조직 정책이 `plain` 을 에이전트에게 맡길 것(`src/org/policy.mjs` 의 `classify`. `decision.owner` 는 `spend`, `irreversible`, `public`, `hire`, `retire`, `merge`, `goal_change`, `budget_change`), 그리고 기본값, 보이는 Review 제목, 보드 제목, 메모 어디에도 오너만 정하는 말(`OWNER_ONLY_RE`: 머지, 배포, 릴리스, 태그, 버전, 결제, 구매, 청구, 비용, 가격, 계정, 비밀번호, 자격 증명, 토큰, 비밀, 권한, 방화벽, 삭제, 제거, 초기화, 재시작, 종료, 강제 푸시, 공개, 지출, 송금, 이체, 환불, 계좌, 입금, 출금, 구매, 구입, 구독, 충전, 주문, 지불, 금액(숫자 앞뒤의 통화 기호나 코드 `$100`, `USD 100`, `5 만 $`, 숫자 뒤의 영어 통화 단어 `20 dollars`, 숫자나 한글 수사 뒤의 한글 통화 단어 `10만 원`, `십만 원`, `5백 원`, 그리고 `3억` 같은 억 단위. `1만 줄` 처럼 만·천만 있거나 `원래`, `불러오기` 처럼 통화로 시작만 하는 말은 금액이 아님), 비용 말(`광고비`, `이용료`, `수수료`, `상품권`, `예산`, `집행`, `유료`, `paid`, `budget`). `order` 는 수량 뒤(`order two more licenses`)나 `a`/`an`/`some`/`new` 뒤에서 정렬할 대상이 아닐 때(`order a list alphabetically` 는 아님, `order a new server` 는 구매)와 `place an order` 일 때 구매. `delete`, `remove`, `wipe`, `drop` 은 잃을 데이터가 목적어일 때만(`remove the old file`, `delete all databases`)이라 `remove extra spaces`, `remove unused imports from files` 는 아님. 한국어는 `삭제`, 또는 그런 데이터 뒤의 `제거`/`지우기`(`브랜치 제거`)만이라 `공백 제거` 는 아님. `배송비` 같은 요금. `나머지` 안의 `머지` 는 머지가 아님과 그 영어 단어)이 없을 것입니다. 종류가 없으면 거절합니다. 기본값은 폰이 고친 뒤의 알림을 화면에 띄운 시각(서비스 워커가 `showNotification` 성공 뒤 `POST /api/p/<id>/shown` `{ rev }` 를 보냄)과, Review 페이지가 최신 수정본의 기본값 줄을 그렸다고 확인한 시각(그린 뒤 `POST /api/p/<id>/shown` `{ rev, source: "page" }` 를 보냄. 예전 수정본을 보여 주는 페이지나 그릴 시각을 받지 못한 페이지는 확인하지 않음) 중 이른 쪽에 보인 것으로 칩니다. 푸시 서비스가 받았지만 폰이 띄우지 않은 알림은 치지 않습니다. 그 시각과 진행 시각은 `data/views.json` 의 `shown` 에 남습니다. 진행 시각은 오너에게 보여 준 시각(줄의 시각, 또는 알림이 약속한 시각)과 아래 규칙 시각 중 늦은 쪽이라, 보낸 때와 보인 때 사이에 정책이 바뀌어도 이르지지 않고, 나중에 바뀌어도 움직이지 않습니다. 페이지는 줄이 화면에 칠해진 뒤(애니메이션 프레임 두 번)에만 확인하고, 확인의 답을 못 받으면 그린 줄을 그대로 둡니다. 저장된 시각은 그보다 이르지 않기 때문입니다. `proceedAt` 은 페이지가 확인한 시각에 `nudge.vetoMin`(60)분을 더한 시각입니다(조직의 `policy.json` 이 있으면 그 값). 조용한 시간에 온 표시 영수증은 그 시간이 끝난 때부터 세므로 그로부터 `nudge.vetoMin` 뒤에 진행됩니다(`src/followup.mjs` 의 `proceedTime`). 고친 뒤의 푸시 본문은 `답이 없으면 HH:MM에 <글>로 진행해요` 로 시작하고(HH:MM은 보낸 시각에 `nudge.vetoMin` 을 더해 분 단위로 버린 값이라 `proceedAt` 보다 늦지 않음), Review 페이지는 `POST /api/p/<id>/viewed` 가 돌려준 시각으로 같은 줄을 보입니다. `/api/here` 의 `waiting` 항목에는 `defaultText` 와 `proceedAt`(보이기 전에는 null)이 붙습니다. 기본값이 보인 보드는 `proceedAt` 까지 계속 세고 `답이 없습니다` 를 받지 않습니다. 기본값이 아직 보이지 않았으면 고친 시각에 답 시간을 더한 때 세기를 멈추고, 세션은 진행하지 말고 오너의 답을 기다리라는 메시지 `[omo-inbox] 기본값이 아직 전달되지 않았습니다: <title> (<id>)` 를 한 번 받습니다. `proceedAt` 이 되면 세션은 턴을 시작하는 메시지 `[omo-inbox] 진행 시각입니다: <title> (<id>)` 를 한 번 받고, 보여 준 기본값으로 진행한 뒤 `inbox reply` 로 알리거나, 되돌릴 수 없는 일로 드러나면 멈춥니다. `proceedAt` 전에 온 의견이나 다른 revise는 이를 취소합니다. 확장은 서버에서 방금 읽은 대기 목록으로만 `진행 시각입니다` 를 보냅니다. 갱신이 실패하면 보류는 유지하지만 아무것도 보내지 않습니다. 세션 시작이나 reload 때 이미 지난 `proceedAt` 은 알리지 않습니다. 그래서 Review는 오너에게 보여 준 시각보다 먼저, 그리고 보여 준 뒤 `nudge.vetoMin` 보다 일찍 진행되는 일이 없습니다.
- 보드를 세는 동안 senpi는 이를 백그라운드 작업으로 보므로 그 턴의 Stop hook은 답 턴까지 미뤄집니다(소유자에게는 omo-inbox 푸시 알림이 알립니다). 보류 중에는 senpi가 goal 카운트다운을 보이지 않고, 하단 `🙋 N` 이 표시입니다. 하위 세션과 senpi가 아닌 세션은 보류도 알림도 받지 않습니다.
- `/reload` 뒤에는 교체된 예전 확장 사본이 senpi가 자기 세대를 stale로 처음 알릴 때 타이머를 멈추므로, 지금 사본만 폴링하고 세션을 깨웁니다.
- omo 프로세스 하나에는 사본 하나만 돕니다. reload는 새 사본을 먼저 불러온 뒤 예전 사본을 종료하므로, 이미 세션 시작을 받은 사본이나 #64 이전 릴리스의 사본은 이전 세대로 보고 새 사본이 넘겨받습니다. 예전 사본의 종료는 새 사본을 멈추지 않습니다. 첫 사본이 세션 시작을 받기 전에 불러온 두 번째 사본은 아무것도 등록하지 않습니다.

세션 id는 `INBOX_SESSION` 또는 `PI_SESSION_ID` 에서 옵니다. 보드 종류 때문에 확장이 바뀌지는 않습니다. 의견을 단 보고 확인을 포함해 `theirs` 보드는 이미 전달합니다.

두 경로는 다릅니다. 우편함 후속 메시지는 자동이라 소유 세션에서 턴을 시작합니다. 대기 알림(`inbox pending`, `/api/here`)은 수동이라 의견이 기다린다고 알리기만 하므로, 소유자 없는 보드는 보이지만 턴으로 전달되지는 않습니다.

### 보고 알림

요청한 일이 화면을 바꿨는데 보드를 올리지 않았으면, final이 폰으로 가기 전에 세션이 알림을 한 번 받습니다. 루트 대화형 세션에서만, 보드 깨우기와 같은 조건으로 동작합니다(하위 세션, task member 세션, `/reload` 뒤 stale 세대, setup 전용 모드에서는 아무것도 하지 않음).

- 구간: 세션 시작, 사용자 요청(터미널 입력, 폰 전달, 보드 피드백), final을 올린 직후에 새 구간이 시작되고 다음 시작까지 이어집니다. 확장이 넣은 입력(작업 깨우기, 모니터 이벤트, 다른 확장)은 구간을 이어 갑니다. 구간마다 시작 시각을 기억하고 skip, reminded 는 false 로 시작합니다.
- visual: 턴 끝에 git으로 판정하며, 세션이 무엇을 봤는지는 보지 않습니다. 화면 파일은 경로가 `.html .htm .css .scss .sass .less .vue .svelte .jsx .tsx` 로 끝나거나 `templates`, `static`, `public`, `web` 디렉터리 아래에 있는 파일입니다. 확인하는 작업트리는 세션 cwd가 속한 저장소와, 구간 안에서 edit 또는 write 도구가 건드린 화면 파일이 속한 저장소의 모든 작업트리입니다. 그중 하나에 커밋하지 않은 화면 파일(`git status`, 추적 안 된 파일 포함)이 구간 시작 이후에 수정됐거나, 구간 시작 이후 날짜(committer date, 머지 제외)의 커밋이 화면 파일을 건드렸으면 true 입니다. 그런 수정 시각과 커밋 시각 중 가장 늦은 것이 변경 시각입니다. 도구 결과의 이미지(스크린샷, 컴퓨터 유즈, 이미지 파일 읽기)와 "스크린샷" 같은 말은 세지 않고, git 밖의 폴더도 세지 않습니다.
- board: 턴 끝에 서버(`GET /api/reported`)로 판정합니다. 구간 시작 이후 이 세션이 보드를 submit, revise 했거나, 변경 시각 이후에 보드에 reply 했으면 true 입니다. 마지막 변경 전에 보낸 reply(피드백을 받았다는 답 등)는 보고로 치지 않습니다. 세션 없이 기록된 이벤트는 보드 소유 세션의 것으로 칩니다. 명령을 어떤 모양으로 실행했는지는 상관없습니다. 서버가 답하지 못하면 알림을 보내지 않습니다.
- skip: 구간 안의 어떤 입력 텍스트에든 `Review 생략` 이나 `보드 생략` 이 있으면 켭니다.
- 발동: 턴 끝이 final로 에피소드를 닫으려 하고, 닫는 이유가 "사용자 중단"도 "goal 막힘"도 아니며, skip 과 reminded 가 꺼져 있고 visual 은 true, board 는 false 면 final을 올리지 않습니다. 대신 세션은 턴을 시작하는 후속 메시지 `[omo-inbox] 화면이 바뀐 작업인데 보고 Review가 없습니다. 바뀐 화면을 보고 Review로 올리세요(visual-board 스킬). 화면이 바뀌지 않았거나 사용자가 Review에서 이미 본 화면이면 그 이유를 한 줄로 적고 끝내세요.` (`details: { reviewReminder: true }`)를 한 번 받고, reminded 를 켜며, 그 턴 끝은 깨어날 턴으로 칩니다. 에피소드는 열린 채로 남고 다음 에이전트 시작이 system 시작으로 이어 갑니다. 다음 턴 끝은 보드가 있든 없든 평소처럼 에피소드를 닫습니다. 그 final은 붙잡아 둔 final, 빈 줄, 새 턴의 글 순서라서 알림에 대한 답이 보고를 덮어쓰지 않습니다.
- 로그: 판정할 때마다 `extension.log` 에 `capture: review check visual=<yes|no> board=<yes|no|unknown|->` 를 적고(visual 이 no 라 서버에 묻지 않았으면 `-`), 알림을 보내면 `capture: review reminder` 를 적습니다.

## 다음 행동
서버는 나를 기다리는 마지막 메시지(`turn`, `done`, `blocked`, 멈춤 마지막 메시지 포함)마다 판정을 계산합니다. 메시지가 올 때, 모델 요약이 올 때, 제공자 목록이 바뀔 때, 그리고 저장된 판정이 30초보다 오래된 대화를 열 때 다시 계산합니다. 서버 시작 때는 이 업데이트 전에 저장된 마지막 메시지도 채웁니다. 진행 항목은 판정이 없습니다.

- 형태: `{v: 1, state, reason, actions, warnings, facts: {git, plan, watch}, source: "heuristic"|"model", at}`.
- 우선순위: `blocked`(종류 blocked) -> `stalled`(멈춤 마지막 메시지) -> `ask`(마무리나 계획 질문이 아닌 물음) -> `plan`(열린 계획을 찾음) -> `ship`(커밋이나 푸시가 안 된 git, 본문의 마무리 표시, 마무리 물음, 모델의 `ship` 힌트) -> `done`.
- 이유: done `남은 일이 없습니다`, plan `계획 <slug> 실행 대기`, ship `커밋 안 된 변경 N개 · 푸시 안 된 커밋 N개`(해당하는 부분만) 또는 `마무리 작업이 남았습니다`, ask `답을 기다립니다`, blocked `막힌 목표를 풀어야 합니다`, stalled `멈춘 작업을 이어가야 합니다`.
- 감지는 마지막 메시지의 끝 1500자를 읽습니다(마지막 메시지에 계획 slug가 없으면 같은 작업 구간의 마지막 세 줄에서도 찾습니다. 다음 단계를 말한 뒤 짧은 보고로 끝내는 경우가 많기 때문입니다): 계획 slug(`/skill:ulw-execute`, `/ulw-execute`, `$ulw-execute` 뒤의 slug), 남은 일 없음 줄(`Next: 없음`, `남은 작업 없음`, `할 일이 없습니다`), 마무리 표시(커밋 안 함, 푸시 안 함, 설치 안 함, `/reload` 필요).
- git 사실: worktree(없으면 cwd)에서 `git status --porcelain=v1 --branch`(`git -C <dir>`), 셸 없음, 제한 3초. 저장소가 아닌 폴더는 `git: null`, 그 밖의 실패나 시간 초과는 `{unknown: true}` 이고 경고 `git 상태를 확인하지 못했습니다` 가 붙으며 git 행동은 없습니다.
- 계획 찾기: 마지막 메시지 끝의 slug를 `.omo/plans/<slug>.md` 로 worktree, cwd, 메인 체크아웃 순서로 찾습니다. `root` 는 `.omo/plans` 를 담은 폴더입니다. 체크하지 않은 `- [ ]` 줄이 남아 있으면 열린 계획입니다. 그 계획을 직접 실행하는 세션(`executes`, 또는 인계받은 slug)에는 계획 제안이 없습니다.
- 모델 힌트: 모델 요약은 `next` 를 담을 수 있습니다(요약 참고). 요약이 모델에서 왔을 때만 씁니다.
- 경고 순서: `커밋 안 된 변경 N개`, `푸시 안 된 커밋 N개`, `상시 감시 N개가 함께 꺼집니다`, `git 상태를 확인하지 못했습니다`.
- 행동(최대 5개, 주 행동은 많아야 하나이고 맨 앞):

| id | kind | label | prompt | 언제 |
| --- | --- | --- | --- | --- |
| `close` | close | `세션 닫기` | - | 모든 상태, done의 주 행동 |
| `new-session` | new-session | `새 세션에서 실행` | `/skill:ulw-execute <slug>` | plan, 주 행동 |
| `commit-push` | continue | `커밋·푸시` | `변경을 커밋하고 푸시해` | 커밋 안 된 변경이 있는 ship, 주 행동 |
| `push` | continue | `푸시` | `커밋을 푸시해` | 푸시 안 된 커밋만 있는 ship, 주 행동 |
| `m1`, `m2` | continue | 모델 label(12자) | 모델 prompt(200자) | done, ship |
| `p:<producer>:<key>` | continue 또는 run | 제공자 label | 제공자 prompt | done, ship, ask, blocked, stalled. run은 살아 있을 때만 |

- 종료된 세션. 대화의 가장 최근 needs-you 마지막 메시지가 `session-closed` 로 닫혔고 더 새 needs-you 항목도 인계도 없으면 행동 가능한 닫힌 마지막 메시지입니다. 그 판정은 close와 run 행동을 빼고 계산하므로 계획 행동과 이어가기 행동만 남습니다. 이어가기는 세션을 다시 열 때까지 우편함에 남습니다.
- 누를 때 재확인: close, commit-push, push, new-session 전에 서버가 git과 계획을 다시 살핍니다. 계획 파일이 사라진 new-session은 `plan_missing`, 그 밖에 사라진 행동은 새 판정과 함께 `stale`, 새 경고가 있는 close는 `confirm: true` 가 필요하고 없으면 경고와 함께 `confirm_required` 입니다.
- 전달: 이어가기는 답장처럼 우편함으로 갑니다. 살아 있는 세션의 close와 run은 `<home>/control/<sid>/<deliveryId>.json` `{v: 1, type: "session-control", action, itemId, deliveryId, issuedAt, producer?, key?}` 를 씁니다. 확장은 우편함 다음에 이것을 읽고 delivery id를 장부에 남긴 뒤 `control` 로 확인합니다. 항목이 닫힌 제어는 `dropped` `item closed`, 10분보다 오래된 제어는 `dropped` `stale` 로 확인합니다. close는 `ctx.shutdown()` 을 부르고 bye가 항목을 `closed-by-owner` 로 닫습니다. 꺼진 세션의 close는 바로 닫습니다. run은 `inbox:action` 을 냅니다(다른 확장의 행동 참고).
- 상시 감시: 확장은 마지막 메시지마다 영구적이고 멈추지 않은 감시 수를 세고(`meta.watch`), `/api/here?watch=<n>` 마다 현재 수를 보냅니다. 닫기 경고는 현재 수를 씁니다.
- 새 세션: new-session은 계획 root에서 `omo --session-id <uuidv7> "/skill:ulw-execute <slug>"` 를 띄웁니다. Orca가 그 폴더를 알면 Orca 탭, 아니면 Windows Terminal로, 다시 열기와 같은 방식입니다. 새 세션이 처음 `/api/here` 를 부르면 인계가 `connected` 가 되고 옛 세션은 `handed-off` 로 닫힙니다(살아 있으면 제어 파일, 꺼져 있으면 바로).
- Orca 탭: 세션이 Orca에서 돌면(`ORCA_TERMINAL_HANDLE` 있음) close가 `bin/close-tab.mjs` 를 띄우고, 이것이 omo 종료를 기다린 뒤 `orca terminal close --tab` 을 실행합니다. `config.json` `next.closeTab: false` 면 하지 않습니다.
- 배포: 이 업데이트 전에 시작한 세션은 제어 파일을 읽지 않습니다. 닫기가 되려면 그 세션에서 `/reload` 를 하세요.

## 요약
요약 요청은 서버가 만들고 결과도 서버가 검사합니다. 확장은 모델만 돌립니다.

- 모델: `config.json` 의 `summary.models`, 기본은 `anthropic-subscription/claude-sonnet-5`, 그다음 `chatgpt-subscription/gpt-6-luna-fast`, 그다음 `anthropic-subscription/claude-haiku-4-5`. 설정되고 인증된 첫 모델을 60초 제한으로 씁니다. 첫 모델이 30초 안에 답하지 않으면 다음 모델을 시작하고, 먼저 온 쓸 만한 답을 씁니다. 세션 자신의 모델은 쓰지 않습니다. `summary.enabled: false` 면 휴리스틱 요약만 씁니다.
- 대체: 모델 요약이 오기 전, 또는 모델이 실패하거나 잘못된 것을 내면 휴리스틱 요약을 보입니다. 인계 블록의 `For you` 줄이나 첫 줄이 제목, `요청: <첫 요청>` 이 하던 일, 경로와 코드를 뺀 글이 본문, 마지막 질문 문장이 묻는 것(질문이 없으면 `직접 실행해야 해요` 처럼 내가 할 일을 말한 마지막 문장), 항목 종류에서 나온 무응답 줄.
- 모양: 제목 40자, 하던 일 120자, 본문 300자, 묻는 것 120자, 이유 달린 선택지 4개까지, 무응답 줄, 설명한 용어 3개까지, 대화에 제목이 없을 때 대화 제목(24자). 권장안은 원문에 있을 때만 나오고, 프롬프트가 지어내지 못하게 막습니다.
- 묻는 것과 용어: `ask` 에는 나에게 하는 물음이나, 원문이 내가 직접 해야 한다고 한 일(실행, 설치, 확인, 창 닫기, 새 세션 시작)을 씁니다. 둘 다 없을 때만 null입니다. 용어는 제목, 하던 일, 본문, 묻는 것 중 한 곳에 그대로 나오는 낱말이어야 하고, 아니면 버립니다. 보드를 기다리는 라벨은 `Review 답`, needs-you를 닫는 라벨은 `내 차례` 입니다.
- 점검과 수정: 서버는 모델 요약을 자르기 전에 점검합니다. 아는 말 목록 밖의 코드나 영문 같은 말, 길이를 넘은 칸, 과정만 말하는 제목, 원문 끝 질문을 빠뜨린 요약, 원문 끝의 할 일을 비운 ask, 원문이 권하는 안을 빠뜨린 질문 요약을 찾습니다. 하나라도 있으면 자른 초안을 저장하고, 문제를 적어 확장에 한 번만 고쳐 쓰기를 요청합니다. 고친 요약은 다시 점검하지 않고 저장합니다.
- 무응답 줄: 모델이 쓰지 않습니다. 서버가 실행 사실로 정합니다. 꼭 답해야 하는 질문은 기다리고(`답이 없으면 그 작업은 하지 않고 기다립니다`), 선택 질문은 시간이 지나면 에이전트가 스스로 판단해 진행하고, 나중에 답하는 질문(`waitForAnswer: false`)은 에이전트가 일을 계속한다고 적고, 권한 요청은 기다리고, 기다리는 턴은 세션이 기다린다고(멈춘 goal이면 goal이 멈춰 있다고) 적고, 막힌 goal은 멈춘 채로 있다고 적습니다. 보고, 진행, 알림, 보드에는 무응답 줄이 없습니다.
- 질문 도구 항목의 권장안: 선택지에 권장 표시(`권장`, `추천`, `Recommended`)가 있는데 요약이 그 선택지를 말하지 않으면, 서버가 본문 앞에 `권장: <선택지>` 를 붙입니다.
- `더 쉽게` 는 같은 요약을 더 쉬운 말로 다시 청합니다.
- 줄: 진행 줄은 바로 휴리스틱 제목을 받고(인계 블록의 `Now:` 칸, 없으면 안내 문장 뒤 첫 문장, 없으면 첫 줄, 40자까지. 영어면 `대기: <label>` 이나 `진행 중`), 그 뒤 40자 이하의 한국어 모델 한 줄이 그 자리를 바꿉니다. `progress.modelLines: false` 면 모델을 부르지 않습니다. 줄 요청은 나를 기다리는 요약을 늦추지 않고, 기다리는 줄 중 가장 최근 3개만 모델을 부릅니다.
- 다음 힌트: turn, done, blocked 항목에는 모델이 `next: {state: "done"|"ship"|"ask", actions: [{label(12자), prompt(200자)}]}` 또는 null을 더할 수 있습니다. actions는 마지막 메시지가 직접 말한 후속 작업(설치, 리로드, 테스트 서버, 배포, 확인)만, 최대 2개입니다.
- 에피소드 마지막 메시지: 요청에 구간(`이번 작업 구간`: 메시지 수, 시각, 끝난 이유, 질문, 끼어들기), 여는 요청, 줄마다 시각과 한 줄(최근 30개), 마지막 메시지(앞 3000, 뒤 1500)를 넣고 8000자를 넘지 않습니다. 결론은 마지막 메시지의 결과이고, 기다리는 줄은 결과가 아닙니다. 멈춤 문구는 정말 멈췄을 때만 씁니다.
- 맥락: 세션 폴더는 제품이 아니라 `세션 폴더` 로 적고, 요약은 에피소드가 실제로 작업한 제품을 말합니다.
- 개인 정보: 요청에 넣는 글은 모두 먼저 `src/redact.mjs` 를 거칩니다(토큰, 키 같은 비밀을 가림). 긴 글은 앞 4000자와 뒤 2000자로 자릅니다. 요약은 이 PC에 남습니다.

## 다시 정리
기다리는 결정에 평소처럼 답하지 않으면 서버는 같은 재촉을 다시 보내지 않습니다. 기다림의 모습을 보고 늦어지는 이유를 추정해, 그 결정을 다른 형태로 다시 쓰게 합니다. 규칙은 `src/followup.mjs` 에 있고(순수 함수: 파일과 시계를 읽지 않음), 조직 기능의 추정 이름, 형태, 넌지 한도를 다시 씁니다(`src/org/proposals.mjs`, `src/org/schedule.mjs`, `src/org/policy.mjs`).

- 대상: 열린 `question` 항목(만료되면 세션이 스스로 판단해 계속하고 닫힌 질문은 답을 받지 않으므로 만료 전에 다시 정리함, 이유 참고), 저장된 다음 판정이 `ask` 인 열린 `turn`·`blocked`·`done` 최종 보고, 상태가 `mine` 인 결정 Review. 권한 요청, 진행 줄, 공지, 보고 Review, 숨긴 스레드(Review는 그 세션의 스레드), `_notices` 스레드는 대상이 아닙니다. 세션이 살아 있는 대상만 봅니다(스레드 상태 참고).
- 신호는 열람을 빼고 모두 대상이 푸시된 뒤(`pushed` 이벤트, 없으면 만든 때)부터 색니다. `viewedAt` 은 그 대상을 마지막으로 본 시각(항목의 seq까지 닿는 스레드 `read` 이벤트, 카드가 화면에 있었으니 푸시 전이어도 칩니다. 또는 Review의 마지막 제출·수정 뒤 `data/views.json` 의 Review 페이지 열람), `elsewhereAt` 은 다른 대상이나 스레드에 처음 한 행동(답, Review 의견, 오너 `activity`, `read`, Review 열람), `askedWhat` 은 같은 스레드에서 뜻을 되묻는 글(`무슨`, `뭔`, `뭐지`, `뭐야`, `뭐냐`, `무엇`, `모르겠`, `헷갈`, `이해가 안`, `이해 안`, `설명해`, `쉽게`, `다시 정리`, `무슨 뜻`, `그게 뭐`, `이게 뭐`), `saidDisagree` 는 반대하는 글(`아니`, `아니야`, `아니라`, `그게 아니`, `왜 이렇게`, `이러면 어떻게`, `그렇게 하면 어떻게`, `말이 안`, `틀렸`), `long` 은 대상의 원래 글(질문의 물음, 최종 보고의 글, Review 제목. 잘린 요약이 아님)이 600자를 넘는 것입니다.
- 이유는 먼저 맞는 것 하나: `viewed`(본 뒤 5분), `elsewhere`(다른 행동 뒤 10분), `late`(푸시 뒤 평소 답 시간. 열린 질문은 그것과 질문 만료 10분 전 중 이른 쪽, 단 푸시 뒤 5분보다 이르지 않음). 결정 Review는 여기서 `late` 가 되지 않습니다. 그 경우는 무응답 알림이 맡습니다(보드 깨우기 참고). 열린 질문은 수집한 `askedAt`(없으면 만든 때)에 `timeoutMs`(없으면 30분)를 더한 시각에 만료됩니다. 평소 답 시간은 질문과 결정 Review의 답 중 답한 시각이 가장 최근인 60개의 푸시부터 답까지 걸린 시간의 75분위이고, 15~120분 사이로 둡니다. 표본이 5개보다 적으면 30분입니다.
- 추정: `askedWhat` 은 `unclear`, `saidDisagree` 는 `disagree`. `viewed` 와 `elsewhere` 는 긴 대상이면 `too_long`, 아니면 `unclear`. `late` 는 `unknown`.
- 형태: `too_long` 은 `short`, `unclear` 와 `disagree` 는 `split`(조직 기능의 표). `unknown` 은 이 대상에 아직 쓰지 않은 `short`, `medium` 중 첫 번째. 이 대상에 이미 쓴 형태는 `short`, `split`, `full`, `medium` 순서의 다음 것으로 넘어갑니다. 다시 쓴 글은 진행 시각을 알리지 않습니다(질문은 엔진의 시간 초과를 그대로 따름). 결정 Review는 세션의 `inbox revise --default` 로만 기본값을 보입니다(보드 깨우기 참고). 오너에게 보여 준 시각보다 먼저, 그리고 보여 준 뒤 `nudge.vetoMin`(60)분보다 일찍 오너 없이 진행하라는 지시는 없습니다.
- 한도: 대상마다 최대 2번, `nudge.minGapMin`(45)분 이상 간격. 모든 대상을 합쳡 하루 `nudge.maxPerDay`(6)번까지이고, 공용 기록 `<조직 홈>/office/owner/followups.jsonl` 에서 셉니다(다시 정리마다 `{at, source, target}` 한 줄. 도리 스레드 감시기도 같은 파일에 쓰고, 두 앱 모두 보내기 전에 잠금 폴더 `<조직 홈>/office/owner/followups.lock` 아래에서 자기 줄을 예약하므로 둘을 합쳐 한도를 넘지 않음). 조용한 시간(조직의 활동 시간대, 없으면 `policy.tz` 기준 23:00~08:00)에는 보내지 않고, 최근 2분 안에 그 대상을 보고 있었으면 보내지 않습니다. 조직의 `policy.json` 이 있으면 그 값을 씁니다.
- 카드 다시 쓰기(질문): 서버가 `followup` 우편함 파일을 쓰고, 확장이 다시 정리 요청으로 요약 모델을 돌립니다. 요청은 평소 요약 요청에 형태별 규칙, 조직의 `office/owner/profile.json` 에 있는 오너 선호와 교정(전부, 최대 200개, 각 160자), 이유를 더한 것입니다. 규칙: 결론 먼저, 모를 만한 말은 바로 옆에 풀이(최대 3개), 선택지마다 오너에게 무엇이 달라지는지, 이 결정이 건드리는 선호와, 권장안이 더 중요한 선호를 해치면 그 선호와 이유(`conflict`), 해치지 않는 안(`alternative`), 답에 따라 일이 달라지는 질문 하나, 없는 사실은 만들지 않음. `short` 는 세 문장 이내, `split` 은 선택지별 영향과 선호와의 관계, `full` 은 무엇을 왜 지금 정하는지 두 줄, 지금까지 한 일, 선택지별 영향, `medium` 은 결론, 배경 한 줄, 선택지별 영향입니다.
- 세션 다시 쓰기(최종 보고와 결정 Review): 세션은 `[omo-inbox] 다시 정리할 결정: <제목> (<id>) - <이유>` 로 시작하는 메시지 하나를 받습니다. 형태, 같은 규칙, 선호 파일 경로가 들어 있고, Review는 `inbox revise` 로 고치거나 다시 정리한 최종 보고로 답하되 같은 질문을 되풀이하지 말라고 적습니다. 최종 보고이면 메시지 뒤 30분 안에 오는 그 세션의 다음 최종 보고가 그 재진술입니다. 재진술에는 `meta.restates`(다시 정리한 항목)와 `meta.followup`(`{why, guess, form, reason}`)이 붙고, 요약은 다시 정리 요청(규칙, 오너 선호와 교정, `conflict` 와 `alternative`)으로 만들며, 푸시는 다시 정리 푸시이고, 이미 보낸 다시 정리 횟수를 이어받아 한도가 재진술에도 적용됩니다. 최종 보고는 카드로 따로 다시 쓰지 않습니다. 되돌릴 수 있고 권장안이 있는 결정 Review이면 메시지는 `inbox revise <id> <boardDir> --default "<글>" --kind <종류>` 로 그 안을 보이라고 합니다(오너만 정하는 결정은 거절됨, 보드 깨우기 참고). 그러면 omo-inbox가 진행 시각을 정해 보여 줍니다(보드 깨우기 참고). 답을 기다리는 질문 도구 호출에는 끼어들지 않습니다.
- 이유 줄은 카드 제목 위에 보이고 푸시 본문 맨 앞에 옵니다: `열어 보시고 답하기 어려워 보여서 쉽게 다시 정리했어요`(봄, 불분명), `길어서 답하기 어려워 보여 짧게 줄였어요`(봄, 김), `다른 일은 보시는데 이건 답이 없어서 쉽게 다시 정리했어요`(다른 일, 불분명), `다른 일은 보시는데 이건 길어서 짧게 줄였어요`(다른 일, 김), `물어보신 부분을 풀어서 다시 정리했어요`(되물음), `권장안이 맞지 않아 보여 선택지를 나눠 다시 정리했어요`(반대), `답이 늦어져 결론부터 다시 정리했어요`(늦음). 카드는 본문 아래에 `conflict` 를 `주의: <내용>`, `alternative` 를 `대안: <내용>` 으로 보여 줍니다.
- 푸시: 다시 정리한 요약(질문의 다시 쓴 카드, 또는 최종 보고의 재진술)은 한 번 푸시합니다. 제목은 `🙋 다시 정리했어요: <스레드 제목>`, 본문은 이유, 헤드라인, 물음(가림 처리, 120자). 카드를 여는 것만 하고, 다시 쓴 글이 다른 안을 권할 수 있으므로 한 번에 답하는 버튼은 없습니다. 세션 다시 정리 뒤 30분 안에 고친 Review도 같은 제목 앞머리와 그 Review 제목으로 푸시하며, 본문은 후속 이유로 시작하고 기본값 줄이 있으면 그 다음에, 메모 또는 위치를 이어 붙여 평소처럼 자릅니다. Review 페이지에는 최신 수정본이 최신 버전인 동안 그 이유를 해당 버전의 제목 위에 표시합니다.
- 기록: 다시 정리마다 스레드 `followup` 이벤트 `{itemId, why, guess, form, reason, tier}` 를 남기고(Review는 `data/board-followups.json`), 다시 정리한 요약은 요약 이벤트에 `{form, why, guess, reason}` 을 갖습니다. 그래서 항목에 `followups` 와 카드가 바뀐 이유가 남습니다.
- 비용: 판정은 저장된 이벤트만 읽고, 모델은 다시 쓸 때(질문의 카드, 최종 보고 재진술의 요약)만 요약 모델로 돌립니다. 기록의 `tier` 는 질문이면 `card`, 최종 보고와 Review면 `session` 입니다.
- 카드 다시 쓰기(질문)의 권장: 다시 쓴 질문 카드에는 다시 쓴 글의 권장안만 표시합니다. 세션의 권장안은 원문 보기에서 원래 문장에 남습니다. `conflict`와 `alternative`는 위 설명대로 표시하고, 원래 카드에는 세션의 권장안을 그대로 표시합니다.
- 스위치: 이 절의 일부를 두 스위치로 끕니다. `rewrite` 는 모든 다시 정리(질문 카드, 최종 보고 재진술, Review 요청)를, `autoProceed` 는 Review 기본값의 자동 진행(보드 깨우기)을 다룹니다. 각각 조직 `policy.json` 의 `followup.rewrite`, `followup.autoProceed`(둘 다 기본 `true`)를 따르고, 세션이 자기 것만 덮어쓸 수 있습니다. 세션 터미널의 `/followup`(`/followup` 은 둘을 보여 주고, `/followup rewrite on|off|policy`, `/followup proceed on|off|policy`)이나 폰 스레드 화면의 `설정` 에서 바꾸며, 둘 다 `POST /api/threads/<sid>/followup` 을 씁니다. 덮어쓴 값은 `data/followup-switches.json` 에 남아 재시작해도 유지됩니다. `rewrite` 가 꺼지면 훑기는 그 세션의 질문, 최종 보고, Review를 다시 정리하지 않고 아무것도 기록하지 않습니다. `autoProceed` 가 꺼지면 그 세션의 `inbox revise --default` 는 400 `auto_proceed_off` 로 거절되고(CLI는 `이 세션은 자율 진행이 꺼져 있습니다: 기본값 없이 답을 기다리세요` 를 출력하고 2로 끝남), 끄는 순간 그 세션의 열린 Review에 저장된 보인 시각과 약속 시각을 거둬 진행 줄, `proceedAt`, `진행 시각입니다` 가 남지 않습니다. 다시 켜면 기본값은 다음에 다시 보일 때부터 셉니다.

## 알림
푸시는 항목 종류와 정책을 따릅니다. 푸시는 보류 시간만큼 기다렸다가, 그 사이 항목이 닫히거나 답을 받았거나 항목이 생긴 뒤 활동이 있으면(터미널에 있음) 취소합니다.

| 종류 / 정책 | 푸시 | 보류 | 버튼 (최대 2) |
| --- | --- | --- | --- |
| question, 필수 아님 | 예 | 15초 | 권장 선택지가 있으면 `권장: <label>`, 그다음 열기 |
| question, 필수 | 예 | 15초 | 열기 |
| permission | 예 | 15초 | 열기 |
| turn | 예 | 30초 | 열기 |
| blocked | 예 | 30초 | 열기 |
| done | 예 | 30초 | next가 경고 없는 done이면 `세션 닫기`, 그다음 열기 |
| progress | 아니오 | - | - |
| board (primary) | 예 | 0 | 열기(새 기획안, 수정안, 답장) |
| 다시 정리한 요약 | 예 | 0 | 열기 |
| notice now / soon | 예 | 0 | 열기 |
| notice fyi | 아니오 | - | - |
| 캐시 알림 | 예 | 캐시가 식기 `config.json` 의 `cacheLeadMinutes`분 전(기본 5) | 열기 |

- 제목은 `🙋 <대화 제목>`, 본문은 제목과 묻는 것을 가려서(redact) 120자까지. 누르면 `/s/<sid>#<itemId>` 가 열립니다. 팀이 보낸 알림은 그 알림이 가리키는 `/org` 또는 `/live` 아래 화면이 대신 열립니다. 같은 대화의 알림은 서로 바꿔 씁니다(`tag: s-<sid>`).
- 주인의 요청에 대한 총괄의 답을 60초 안에 보이는 화면에 뜨지도 않고 진행 중인 대화에서 소리로 전해지지도 않으면 평소 알림 규칙에 따라 폰으로 한 번 보냅니다: 키 `inquiry:<id>:answered`, 제목 `총괄의 답`, 본문은 요청과 답의 앞 120자(둘이 알림 길이에 다 들어가지 않으면 요청을 줄이며, 카드에는 전문이 그대로 있음), 또는 키 `inquiry:<id>:unanswered`, 제목 `총괄이 답하지 못했습니다`, 본문은 요청과 끝난 이유(`10분 동안 소식 없음`, `30분 넘김`, `세션이 답 없이 끝남`), 그리고 마지막 진행 줄(`마지막 진행: <줄>`)입니다. 둘 다 `/live?c=<convId>`를 열고, 각각 많아야 한 번 갑니다.
- 조직의 알림은 주인의 일과를 따릅니다(Proposals and nudges 참고). 주인의 하루에 한 번 `owner:briefing`을 보냅니다. 제목은 `오늘 브리핑`이고 `/org#me`를 엽니다. 줄은 결정 대기, 오늘 내 시간, 못 놓은 내 시간, 멈춘 일, 시작 단계(`조직 준비: 조사`, `컨설팅`, `조직안`)입니다. 못 놓은 내 시간 줄에는 그런 목표가 모두 제목과 분으로 나옵니다. 알림이 너무 길어지면 제목을 줄이고, 그래도 모자라면 다른 줄은 건수만 남깁니다. 그래도 다 적을 수 없을 만큼 많으면 전체 건수와 총 분을 적고, 제목을 6자까지 줄여 순서대로 들어가는 만큼 적은 뒤 나머지를 `외 N건`으로 적습니다. 내용이 있는 줄만 나옵니다. 시작 단계 줄은 다른 줄이 있을 때만 붙습니다. 단계가 바뀔 때마다 따로 알림이 가기 때문입니다. 다른 줄이 없으면 브리핑을 보내지 않습니다. 주간 계획을 짜는 동안에는 브리핑이 기다립니다: 지금의 목표, 일정, 일과에 맞는 주간 계획이 저장되고(또는 저장하지 못하고) 열린 `weekplan` 도켓이 없을 때 나가므로, 아직 바뀔 수 있는 계획으로 내 시간을 알리지 않습니다. 이 기다림은 도켓을 끝낸 주기의 다음 주기에 끝납니다. 도켓은 만들어진 지 30분이 지난 첫 주기에 끝납니다(Goals and calendar 참고). 새 브리핑은 앞 브리핑을 대신합니다.
- 캐시 알림: `🔥 캐시가 <n>분 뒤 식습니다`. 항목과 따뜻한 시각마다 한 번, 대화에 활성 goal이 없고 항목이 열려 있을 때만.
- 서버를 다시 시작하면 열린 항목으로 일정을 다시 짭니다. 지난 보류는 60분이 안 된 항목이면 바로 보냅니다.
- 에피소드: 줄은 푸시하지 않습니다. 마지막 메시지만 평소의 30초 보류로 푸시하니, 요청 하나에 푸시 하나입니다.
- 멈춤 감시: 열린 에피소드의 세션이 마지막 줄 뒤 `episode.stallMinutes`(기본 60, 5-240으로 맞춤) 동안 쉬면 줄들로 만든 멈춤 마지막 메시지 하나를 푸시합니다. 세션이 없어졌으면 아무것도 보내지 않습니다. 바쁨 보고가 오면 멈추고, 서버를 다시 시작하면 다시 짭니다. `INBOX_EPISODE_STALL_MS` 가 밀리초로 덮어씁니다(테스트).
- 걸린 푸시는 소유자 활동만 취소합니다. 시스템 시작(goal 이어가기, 작업 깨우기)은 항목을 넘기지만 푸시를 취소하지 않습니다.
- 숨긴 대화는 항목 푸시도 캐시 푸시도 보내지 않습니다. 숨긴 동안 온 항목, 숨길 때 아직 기다리던 항목은 처리됨(`pushedAt`)으로 표시하고, 숨김 해제나 서버 재시작 뒤에도 나중에 보내지 않습니다. Review 알림은 그대로입니다.
- `INBOX_PUSH_SINK=<file>` 은 보낼 푸시를 보내지 않고 JSON 한 줄로 덧붙입니다(테스트와 QA).

### 보드 알림

나에게 뭔가 오면 Inbox가 닫혀 있어도 브라우저에 알림이 뜹니다. 알림을 누르면 그 기획안(`/p/<id>`)이 열립니다.

| 계기 | 제목 | 본문 |
| --- | --- | --- |
| 새 기획안(`existing` 재제출은 제외) | `새 Review · <title>` | `<제품> · <브랜치>` |
| `inbox revise` | `수정본 <rev> · <title>` | 수정 메모, 없으면 `<제품> · <브랜치>` |
| `inbox reply` | `답이 왔습니다 · <title>` | 답 문구를 120자까지 |

내가 보낸 의견과 `inbox close` 는 알리지 않습니다. 푸시는 HTTP 응답을 보낸 뒤에 보내므로 응답을 늦추지 않고, 보내기에 실패하면 `logs/server.log` 에 남깁니다.

Inbox 머리글에서 브라우저마다 한 번 켭니다. `알림 받기` 는 권한을 묻고, `/sw.js` 를 등록하고, 브라우저의 푸시 서비스로 구독한 뒤 구독 정보를 `/api/push/subscribe` 로 보냅니다(PC 페이지와 tailnet 페이지 모두 가능. Funnel은 다른 곳과 마찬가지로 거부). 서버는 본문이 `새 Review와 답이 오면 알려 드립니다` 인 환영 푸시로 답합니다. `알림 켜짐` 을 누르면 다시 꺼지고, `알림 막힘` 은 브라우저가 권한을 막았다는 뜻입니다. 페이지가 보안 컨텍스트가 아니거나(tailnet `https` 페이지와 `127.0.0.1` 은 맞고, 평범한 `http://<ip>` 페이지는 아님) 브라우저가 푸시를 지원하지 않으면 버튼이 숨겨집니다.

`<home>/push/` 에 저장합니다: `vapid.json`(서버의 P-256 키 쌍. 처음 쓸 때 만들고 임시 파일에 쓴 뒤 이름을 바꿈)과 `subscriptions.json`(endpoint당 한 항목: `endpoint`, `keys`, `created`, `ua`, `via`). 둘 다 비밀이며 이 PC에만 있습니다. 보내기는 구독의 endpoint로 `TTL: 86400`, `Urgency: high`, VAPID `Authorization` 헤더(ES256 JWT, 12시간), RFC 8291 `aes128gcm` 본문을 담아 POST하는 것입니다. 201/202면 전달, 404/410이면 구독을 지우고, 그 밖은 로그를 남기고 구독을 둡니다.

한계:

- 내용(제목, 본문, `/p/<id>`)은 브라우저까지 종단 간 암호화되어, 푸시 서비스(Google, Mozilla, Apple)는 무언가 보냈다는 사실만 봅니다.
- PC가 켜져 있고 서버가 돌고 있어야 합니다. 서버가 꺼져 있으면 쌓아 두지 않습니다.
- Android(삼성 인터넷): 탭과 브라우저를 닫아도 옵니다. 단 브라우저 앱을 강제 종료했거나 배터리 제한을 걸었다면 오지 않습니다.
- PC: 브라우저 프로그램이 실행 중이어야 합니다(백그라운드 프로세스면 충분하고 탭은 닫아도 됩니다).
- 브라우저마다, origin마다(PC의 `http://127.0.0.1:4387`, 휴대폰의 tailnet `https` origin) 따로 구독합니다.

## 다른 확장의 공지
다른 확장은 `pi.events` 에 `inbox:notice` 를 보내 Inbox에 글을 올릴 수 있습니다. 확장이 세션과 cwd를 채워 `POST /api/notices` 로 넘깁니다. 셸에서는 `inbox notify` 가 같은 일을 합니다.

모양(v1): `{v: 1, producer, dedupeKey, title, body?, urgency, session?, cwd?, expiresAt?, url?, actions?}`.

- `producer` 는 `^[a-z0-9-]{1,40}$`, `dedupeKey` 는 `^[A-Za-z0-9._:-]{1,80}$`, `title` 1-80자, `body` 500자까지.
- `urgency` 는 `now`, `soon`(푸시, 나를 기다림), `fyi`(푸시 없음).
- `expiresAt` 은 ISO이고, 지난 공지는 `expired` 로 닫힌 것으로 읽습니다. `url` 은 상대 경로나 https. `actions` 는 `["ack", "open-url"]` 의 부분집합.
- producer와 dedupe 키가 같은 새 공지는 앞의 열린 공지를 `superseded` 로 닫습니다. 세션 없는 공지는 `알림` 대화로 갑니다.
- 오류는 400이고 문제마다 `details` 한 줄입니다.

예: keepalive 확장이 캐시가 식는다고 알리기.

```ts
pi.events.emit("inbox:notice", {
	v: 1,
	producer: "omo-keepalive",
	dedupeKey: "cache-cooling",
	title: "캐시가 곧 식습니다",
	body: "5분 안에 이어 가지 않으면 다음 요청이 느려집니다",
	urgency: "soon",
});
```

```powershell
node "<home>/app/bin/inbox.mjs" notify --producer omo-keepalive --key cache-cooling --title "캐시가 곧 식습니다" --urgency soon
```

## 다른 확장의 행동
다른 확장은 `pi.events` 에 `inbox:actions` 를 내서 세션의 마지막 메시지에 버튼을 더할 수 있습니다. 확장이 목록을 검사해 `POST /api/threads/<sid>/actions` 로 보내고, 다시 연결되면 또 보냅니다.

형태(v1): `{v: 1, producer, actions: [{key, label, prompt?, run?}]}`.

- `producer` 는 `^[a-z0-9-]{1,40}$`, 행동 0개에서 4개, `key` 는 `^[A-Za-z0-9._:-]{1,40}$`, `label` 1자에서 12자, `prompt`(1자에서 300자)와 `run: true` 중 정확히 하나.
- producer마다 가장 최근 목록이 이깁니다. 빈 목록은 그 producer를 지웁니다. 행동은 기본 행동 뒤에 `p:<producer>:<key>` 로 나옵니다.
- `prompt` 행동은 답장처럼 세션에 갑니다. `run` 행동은 세션이 살아 있을 때만 보이고, 누르면 제어 파일을 쓰고 확장이 그 세션에서 `inbox:action` `{v: 1, producer, key, itemId, session}` 을 냅니다.

예: 미리보기를 열어 주는 확장:

```ts
pi.events.emit("inbox:actions", {
	v: 1,
	producer: "omo-preview",
	actions: [{ key: "open", label: "미리보기 열기", run: true }],
});

pi.events.on("inbox:action", (event) => {
	if (event.producer !== "omo-preview" || event.key !== "open") return;
	openPreview();
});
```

## Live voice
`/live`는 총괄비서와의 음성 대화입니다. 손에 든 폰이나 주머니 속 폰을 염두에 두고 만들었습니다. 총괄비서는 레지스트리의 이름으로 말합니다. 팀이 없으면 이름 없는 음성비서입니다. 이 목소리는 총괄비서의 목소리입니다: 주인과 바로 이야기하고, 생각이 필요한 것은 총괄 자신의 세션에 넘긴 뒤 답을 짧게 전합니다. 주인이 말한 지시를 정리해 넘기고, 결과를 듣기 쉬운 형태로 되읽어 줍니다.

- 한 번 누르면 대화가 시작됩니다. 브라우저 음성(`webspeech`)은 약 1.5초 동안 새 인식 결과가 없거나 인식이 끝나면 확정된 구절을 한 메시지로 묶어 보냅니다. 답하는 동안에는 듣지 않고 답이 끝나면 다시 듣습니다. Gemini는 답을 재생하는 동안 마이크 소리를 보내지 않습니다. 브라우저 음성이나 Gemini의 답을 끊으려면 상태 칩을 누르세요. OpenAI는 WebRTC로 계속 듣기 때문에 말로도 답을 끊을 수 있습니다. 답을 끊는 것은 답이 나오는 동안 시작한 말뿐입니다. 답이 시작될 때 아직 받아쓰는 중이던 문장은 그 답 앞의 차례가 되고, 답보다 먼저 한 말의 받아쓰기 조각은 답이 시작된 뒤에 도착해도 아무것도 끊지 않습니다. OpenAI는 받아쓰기에 붙은 시각으로 이를 가리고, Gemini는 재생 중 마이크가 꺼져 있어 그때 받아쓴 말은 모두 그 전에 한 말입니다. OpenAI와 Gemini는 모두 에코 제거, 잡음 억제, 자동 음량 조절을 요청합니다. 카드 받아쓰기는 답이 시작되면 멈추고 재생 중에는 쓸 수 없습니다.
- 입력한 글도 같은 대화로 들어갑니다. 허용된 음성 업체가 없으면 페이지는 글 대화가 됩니다.
- 지시와 세션에 보낼 말을 대화에서 초안으로 만듭니다. 정확한 초안은 바로 카드에 뜨며, 카드의 `보내기`를 눌러야만 확정됩니다. 대화로 고치거나 취소할 수 있습니다. 말하거나 입력한 “응”은 아무것도 확정하지 않으며, 라이브 `confirm_instruction` 도구는 `needs_tap`으로 답합니다.
- 키 없는 대화에서는 발화 전체가 `취소`, `그만`, `됐어`, `cancel`, `never mind`일 때만 초안을 취소합니다. 부정이나 “instead”가 들어간 다른 말은 취소가 아니라 수정입니다.
- `/live`의 `next_item`과 `answer`는 결정 자체를 보여 줍니다. `/live`와 `/org` 모두 현재 문구와 최초 선택지를 표시합니다. 리비전은 질문, 본문, 음성 문구 또는 형식만 바꿉니다. 선택지(고유한 공백 아닌 값, 표시 이름과 실행 인자), 대상, 작업 ID는 처음 정한 뒤 바뀌지 않습니다. 예외는 하나입니다: 조직안의 새 리비전은 조직안, 승인 선택지의 digest, 대상을 바꾸고 카드 epoch를 올립니다. 일반 열기 명령은 `supersedes`를 거부합니다. 카드에서 `음성으로 답변`을 눌러 입력란에 받아쓸 수 있습니다. 음성 입력을 쓸 수 없으면 이 버튼은 표시되지 않습니다. 받아쓴 내용을 검토한 뒤 답변 또는 선택 버튼을 눌러야 전송합니다. 브라우저 음성 또는 허용된 음성 업체를 쓰며, 카드를 닫거나 전송하면 녹음이 끝납니다.
- 주인이 답하려면 제안, 표시된 리비전, 정확한 선택지 또는 답변에 묶인 일회용 토큰이 필요합니다. 효과가 있는 결정은 화면에서 받은 `cardEpoch`를 요청에 포함해야 하며, 서버가 현재 값으로 대신하지 않습니다. 서버를 재시작한 뒤 대화를 이어 가면, 그 대화에서 표시했고 아직 열린 결정을 저장된 제안의 현재 리비전으로 복원합니다.
- 효과가 있는 결정은 변경을 기록하기 전에 표시 당시의 지문을 확인합니다. 리비전이나 대상이 바뀌거나 전제 조건이 맞지 않으면 기록을 바꾸지 않고 거부합니다. 주인의 HTTP 제안·보고 확정(`proposal.answer`, `work.decide` 및 확정 별칭)은 유효한 토큰 없이 실행할 수 없습니다.
- 서버는 유료 세션을 시작할 때나 서버가 답하는 턴마다 사실 블록을 만듭니다: 말하는 이(이름, 역할, 임무), 조직(가동 중이나 멈춤, 팀별 리더와 담당자와 열린 목표, 열린 일과 기다리는 결정), 실행 상태(음성 업체, 두뇌 모델, GPT-Live와 Gemini의 상태, 직전 답의 대기 시간, 모델 시간, 호출 수), 현지 날짜와 시각입니다. 유료 세션의 두뇌 모델 줄에는 업체의 실시간 모델을 적습니다. GPT-Live는 도구 처리를 맡기는 모델도 따로 적습니다. 음성 두뇌의 생각 깊이는 서버가 답하는 턴에만 적고, 총괄 자신의 생각 깊이는 `[총괄]` 블록에 어느 쪽이든 적습니다. 사실이나 도구 결과에 없는 것은 모르는 것입니다: 총괄은 모른다고 말하고 원인, 숫자, 이름을 지어내지 않습니다. 왜 느렸는지 물으면 사실에 있는 직전 답의 대기와 모델 시간을 초로 말하고, 원인은 모른다고 말합니다. 기다리는 항목(`next_item`)은 주인이 소식, 보고, 기다리는 일을 물을 때만 읽습니다.
- 조직이 있으면 사실에 `[소유자]` 블록도 들어갑니다: `이름: 모름`(주인의 이름은 저장하지 않으며, 총괄이 주인을 자기 이름으로 부르지 않게 하는 줄), 일과 줄, 지금이 활동 시간대인지 조용한 시간대인지, 최근 선호 5개와 정정 5개, 오늘 내 시간, 못 놓은 내 시간. 총괄은 주인의 일과, 선호, 내 시간을 여기서 답합니다.
- 활성 총괄이 있으면 사실에 `[총괄]` 블록도 들어갑니다: 총괄 세션의 모델과 생각 깊이, 총괄이 지금 하는 일이나 기다리는 일과 그 분 수, 요청이면 보고한 진행 줄 수와 마지막 줄과 그 뒤로 지난 분(`하는 일: 요청 "<intent>" (3분째), 진행 2번, 마지막 "<줄>" (1분 전)`, 없으면 `하는 일: 없음`), 지난 30분 안에 끝난 요청과 답했는지 여부, 못 했으면 그 이유, 그리고 이 대화가 지난 24시간 안에 한 요청에 총괄이 낸 가장 최근 답 `마지막 답 (<HH:MM>): <답>`입니다. `<HH:MM>`은 답한 시각(정책 시간대)이고, `<답>`은 그 답의 `총괄의 답` 줄에서 `총괄의 답: `을 뺀 요약이며, 그 줄이 아직 없으면 `근거:` 줄을 뺀 답을 평소의 말하기 다듬기로 줄인 것입니다(남는 것이 없으면 `총괄의 답이 카드에 있습니다.`). 그런 답이 없으면 이 줄은 빠집니다. 유료 대화는 시작할 때 한 번만 사실을 받으므로 `chief_status` 도구가 같은 줄 전부(`lines`)와 짧은 `speech`를 줍니다. 서버 두뇌 모델의 답이 블록 이름으로 시작하면(`[총괄] …`) 그 이름은 빼고 말합니다.
- 넘기기: 목소리는 사실이나 도구 결과에 있는 것은 바로 답합니다. 판단, 계획, 조사, 의견은 `ask_chief {intent}` 도구로 총괄에게 넘기고(주인의 의도 한 문장과 최근 대화), `총괄에게 넘겼습니다: <intent>`라고 말합니다. 탭은 필요 없습니다. 도구는 바로 돌아오고 대화는 이어지며, 목소리는 총괄의 답을 지어내지 않습니다. 팀이나 리더에게 가는 작업 지시는 여전히 카드로 초안을 만들고, 총괄에게 보낸 지시는 여전히 거부합니다. 서버 두뇌가 도구를 부르지 않고 넘겼다거나 초안을 만들었다고 말하면(열린 요청이나 초안이 없을 때), 서버는 도구를 부르거나 하지 않았다고 말하도록 한 번 더 묻고, 또 그렇게 말하면 실패 문장으로 바꿉니다. 다만 넘겼다는 말이 이 대화에서 지난 30분 안에 끝난 요청을 가리킬 수 있으면 그대로 말합니다. 빈 답도 한 번 더 묻고, 또 비면 실패 문장으로 바꿉니다: 서버가 답하는 턴은 침묵으로 끝나지 않습니다.
- 요청이 열려 있는 동안 페이지는 요청마다 카드 하나를 보입니다. 세션이 시작되기 전에는 `총괄에게 넘김`, 그 뒤에는 `총괄이 하는 중`이며, 요청과 총괄이 보고한 진행 줄마다 정책 시간대의 `HH:MM <줄>`이 들어갑니다. 새 줄은 그 카드를 바꿀 뿐 카드를 늘리지 않습니다. 카드는 소리 내어 읽지 않고, 목소리로 물으면 `chief_status`가 총괄이 어디까지 왔는지 알려 줍니다. 새로 고침해도 카드가 돌아옵니다.
- 총괄은 자기 세션에서 답합니다(Chief secretary 참고). 페이지는 `POST /api/live/inquiries`를 열어 두고, 답이 오면 그 요청의 열린 카드 자리에 전문이 담긴 `총괄의 답` 카드를 보이고 `총괄의 답: <요약>` 답 줄을 더합니다. 요약은 `근거:`로 시작하는 줄을 빼고(그 밖에 아무것도 없는 답은 모델에 묻지 않고 `총괄의 답이 카드에 있습니다.`라고 말함) 서버 두뇌 모델이 한 번 만들며(결론 먼저, 한두 문장), 그 호출이 실패하면 평소의 말하기 다듬기를 씁니다. 진행 중인 대화의 다음 쉼에서 소리 내어 전합니다: 브라우저 음성은 그대로 말하고, GPT-Live에는 `session.commentary.append`로, Gemini에는 `clientContent` 사용자 턴으로 보내며, 둘 다 앞에 `[총괄의 답]`을 붙입니다. 소리 내기 전에 페이지가 목소리를 예약하므로(`speak: true`를 붙인 `inquiry.heard`) 같은 대화의 두 페이지도 한 번만 말합니다. 결과는 카드가 보이는 화면에 떴거나 업체가 그 글을 받았을 때만 들은 것으로 치고, 예약만으로는 치지 않으므로 예약한 뒤 사라진 페이지가 있어도 폰 알림은 갑니다. 유료 업체가 주인에게 아직 답을 빚지고 있거나 앞서 알린 말의 받아 적기가 아직 오지 않은 동안에는 알리지 않으며, 업체가 그 말을 받아 적은 글은 보이기만 하고 턴으로 다시 저장하지 않습니다. 브라우저 음성은 주인의 말을 아직 알아듣는 중이거나 답을 말하는 중이면 기다립니다. 진행 중인 대화가 없으면 아무것도 말하지 않고 카드만 기다리며, 새로고침 뒤에는 말없이 다시 보입니다.
- 열린 요청은 마지막 신호(만든 때, 세션 시작, 진행 줄) 뒤 10분이 지나면, 그리고 무엇이 오든 만든 지 30분이 지나면 답 없음으로 끝납니다. 세션이 답 없이 끝나면 서버가 다음 점검(1분쯤 뒤)에 같은 세션을 한 번 더 띄우고, 두 번째로 끝나면 요청을 바로 끝냅니다. 끝은 증거가 있을 때만 셉니다. 세션의 모든 시도가 종료 영수증을 남겼고 그 세션이 하나도 돌지 않아야 합니다. 아직 영수증이 없는 세션이나 sink가 기록만 한 실행은 조용함 규칙에 맡깁니다. 주인은 요청, 끝난 이유, 마지막 진행 줄(`마지막 진행: <줄>`)을 담은 `총괄의 답 없음` 카드와 함께 한 번 듣습니다. 말에는 요청도 진행 글도 넣지 않고, 요청을 넘긴 시각, 끝난 이유, 어디까지 갔는지만 한 문장으로 말합니다. 조용했으면 `<H>시 <M>분에 넘긴 요청에 총괄이 아직 답하지 못했고,`, 30분이 지났으면 `<H>시 <M>분에 넘긴 요청에 총괄이 30분 안에 답하지 못했고,`, 세션이 끝났으면 `<H>시 <M>분에 넘긴 요청은 총괄 세션이 답 없이 끝났고,` 뒤에 `진행 보고는 <n>번, 마지막은 <m>분 전입니다.` 또는 보고가 없으면 `진행 보고는 없었습니다.`가 붙습니다. 시각은 주인의 시간대로 24시간제이고 정각이면 `<M>분`을 뺍니다. `<n>`은 보고 전체 횟수이고, 1분이 안 되면 `<m>분 전` 대신 `방금`입니다. 이 말은 아직 듣지 않은 채 보낼 때마다 그때의 요청 기록으로 새로 만들므로, 다시 보내면 그 순간의 시간을 말하고 이전 빌드가 저장한 문장은 다시 쓰지 않습니다. 대화 줄은 그래도 한 번만 남습니다. 조용했거나 30분이 지난 경우 같은 세션에서 늦게 온 답도 받아서 답으로 전합니다. 그 카드는 답 없음 카드를 대신하고 줄은 따로 더해집니다. 답 없음에 대한 확인은 그 뒤에 온 답을 들은 것으로 치지 않습니다.
- 넘기기를 거부할 때는 각각 한 줄로 말합니다: 조직 없음(평소 문장), `총괄이 없습니다.`, `팀이 멈춰 있어 총괄에게 넘길 수 없습니다.`, `총괄의 예산이 다 차서 넘길 수 없습니다.`(예산 카드가 예산 기간마다 한 번 열림), 열린 요청이 셋이면 `총괄이 처리 중인 요청이 세 건이라 더 넘길 수 없습니다.`. 같은 대화에서 같은 의도의 요청이 열려 있으면 새로 만들지 않고 `이미 총괄에게 넘긴 요청입니다: <intent>`라고 말합니다.
- `org_overview` 도구는 명단이 담긴 `팀` 카드를 화면에 띄웁니다.
- GPT-Live와 Gemini는 들을 수 있을 때에만 준비된 것으로 치고, 그때 칩이 `연결 중`에서 `듣는 중`으로 바뀝니다: GPT-Live는 `session.started` 이벤트와 첫 받아 적기 중 먼저 오는 것, Gemini는 `setupComplete` 메시지입니다. 브라우저 음성은 브라우저에 인식 시작을 요청하자마자 `듣는 중`이 됩니다.
- 주인이 시작한 대화의 업체가 처음 준비되면 총괄이 인사합니다: 이름과 함께, 조직이 멈췄거나 결정이 기다리면 그것을 말합니다. 최근 10분 안에 턴이 있던 대화의 인사는 `말씀하세요.`뿐입니다. 서버가 인사 턴으로 저장하고 페이지가 보입니다. 브라우저 음성은 소리로도 말하되 조용한 대화에만 말합니다: 나오는 소리가 없고, 알아듣는 중인 주인의 말이 없고, 예약 중이거나 말할 차례를 기다리는 총괄의 답이 없고, 앞서 말한 것의 받아 적기를 기다리지 않을 때입니다. GPT-Live와 Gemini는 보이기만 합니다. 스스로 다시 시작한 업체(다시 연결, 유휴 종료 뒤 깨운 대화)는 인사하지 않고, 그 업체 실행이 끝나거나 바뀐 뒤에 서버에서 돌아온 인사는 보이지도 말하지도 않습니다.
- GPT-Live가 도구 처리 모델에 일을 넘긴 동안(`session.delegation.created`, 또는 안에 담긴 `response.created`나 `response.in_progress`부터 그 위임의 안에 담긴 `response.completed`, `response.failed`, `response.incomplete`까지) 말하고 있지 않으면 칩은 `생각 중`입니다. 안에 담긴 `response.failed`가 오면 `GPT-Live 오류: <코드>`(그 `error.code`, 없으면 `failed`) 줄이 더해집니다.
- 답하는 동안 쌓인 턴은 합칩니다: 앞의 턴은 답을 받지 않고(`merged: true`), 마지막 턴이 모든 글을 모아 한 번 답을 받습니다.
- 60초 안에 보내지 못한 말 턴은 보내지 않습니다.
- 두뇌에 주는 이어 가기 블록에는 최근 30분의 턴만 들어갑니다.
- 주제 목록은 열린 주제, 세워 둔 주제, 닫힌 주제를 보여 줘서 "어디까지 했지"에 답이 있습니다. 상태 띠는 상태와 업체를, 카드는 말한 내용(보고, 결정, `show` 카드)을 보여 줍니다.
- 비서는 초안을 한 번 되읽고 카드를 눌러 달라고 합니다. 되읽기와 카드는 부호와 소수점이 있는 수량, 완료 조건, 기한의 날짜와 현지 시각을 보존하며, 정책의 시간대와 다르면 시차도 표시합니다. `policy.voice.maxChars`보다 길거나 음성 정리가 뜻을 바꿀 내용(URL, `#`, `*`, 경로, 긴 해시 등)이 있으면 정확한 내용은 카드에 그대로 두고 음성은 카드로 안내합니다. 세션에 보낼 말을 되읽을 때는 말할 수 있는 세션 제목도 함께 읽습니다. 확정된 말은 서버가 한 번 전달합니다.
- 주제 이동에는 지금 이야기가 어디 있는지 이름으로 답합니다.
- 답은 짧습니다: 한 턴에 최대 2문장, 질문 1개, 280자(`policy.voice`). 유료 음성 세션(openai-live, gemini-live)은 5분 동안 말이 없으면 끝나고, 하루 120분을 넘기면 그날 유료 음성은 멈춥니다. 서버는 화면의 `/api/live/watch` 호출로 이 시간을 잽니다. 자정을 넘긴 세션은 두 날 모두에 셉니다.

`/org`에는 유료 업체마다 설정된 실시간 모델이 이름 옆에 보입니다: 기본값은 GPT-Live가 `gpt-live-1.1`(도구 처리는 `gpt-6-luna`), Gemini가 `gemini-4-live`입니다.

업체: `openai-live`, `gemini-live`, `webspeech`(브라우저의 키 없는 인식), `text`(글만), `fake`(테스트). 키는 `<home>/live-keys.json`이나 환경 변수 `OPENAI_API_KEY`, `GEMINI_API_KEY`에서 옵니다. 업체는 쓸 수 있으면 `config.json` `live.vendor`이고, 아니면 `openai-live`, `gemini-live`, `webspeech` 중 처음으로 쓸 수 있는 것입니다. `policy.voice.allowed`에 있으면 쓸 수 있고, 유료 업체는 키와 오늘 남은 시간도 있어야 합니다. 허용 목록이 비어 있으면 `text`입니다. 서버는 페이지에 키가 아니라 짧게 사는 세션만 넘깁니다. 주인이 넣은 키 없이 유료 사용이 시작되는 일은 없습니다. `config.json` 키 `live`에 페이지 설정(`vendor`, `openaiModel`, `openaiVoice`, `openaiBackendModel`, `geminiModel`)이 있습니다.

업체에 연결하고 마이크를 여는 건 그 업체가 `policy.voice.allowed`(기본값 `["webspeech", "openai-live", "gemini-live"]`)에 있을 때뿐입니다. 이 목록을 바꾸는 건 외부 효과라서 탭이 필요하고, `voice.allowed` 키 자체의 `policy.set`으로만 바꿀 수 있습니다: 다른 키의 쓰기가 실제 목록을 바꾸게 되면(`voice` 통째로) `protected_leaf`로 거절되고 아무것도 바뀌지 않습니다. `export.titles`와 두 결정 목록 `decision.tap`, `decision.owner`도 같아서, 탭이 필요한 범위를 음성으로 낮출 수 없습니다. `inbox org init --confidential`로 만든 홈은 빈 목록으로 시작합니다: 주인이 하나를 켜기 전까지 어떤 음성 업체도 허용되지 않고 `/live`는 글 대화로 남습니다.

사용량: GPT-Live는 `session.usage.updated`(약 1분마다)와 `session.closed`로 음성 초와 맥락 창 사용 비율을, 위임한 응답마다 안에 담긴 `response.completed`로 토큰을 알립니다. 첫 알림부터 다음 업체가 시작될 때까지 페이지는 칩 아래에 `음성 <시간> · 토큰 <n> · 맥락 <p>%`를 보입니다: `<시간>`은 최신 `usage.seconds`를 1분 미만이면 `<s>초`, 아니면 `<m>분 <s>초`로, `<n>`은 이번 업체 실행에서 위임한 응답들의 `input_tokens`와 `output_tokens` 합을 1000 미만이면 그대로, 아니면 천 단위 소수 한 자리와 `k`로(`18.2k`), `<p>`는 최신 `context_window.usage_ratio`를 정수 퍼센트로 씁니다. 아직 알려지지 않은 부분은 빠집니다. Gemini와 브라우저 음성은 사용량을 알리지 않으므로 이 줄이 없습니다. GPT-Live를 멈출 때는 `session.close`를 보내고 마이크와 소리를 바로 끄며, `session.closed`와 최종 사용량을 받기 위해 연결을 최대 3초 더 둡니다.

화면 유지: 대화 중에는 화면 wake lock을 잡습니다. 이어 가기: 모든 턴이 서버에 저장되어, 새로고침이나 끊긴 연결 뒤에도 같은 대화가 이어집니다. 페이지는 `/api/live/session`을 묻기 전에 `/api/live/watch` 반복을 시작하고, 업체 실행이 끝날 때마다(시작 실패 포함) `POST /api/live/end {convId}`를 보냅니다. 주머니 보호: `주머니 잠금`이 길게 눌러 풀 때까지 잘못된 탭을 막습니다.

서버 두뇌는 도구 없이 살려 둔 `omo --mode rpc` 프로세스 하나입니다. 음성 헌장, 도구 목록, 두뇌 규칙이 시스템 프롬프트입니다. 첫 질문을 기다리지 않고 대화가 시작될 때 두뇌를 켭니다. 매 질문은 빈 대화에서 시작합니다. 10분 동안 쓰지 않거나 모델, 생각 깊이, 시스템 프롬프트가 바뀌면 프로세스를 끝냅니다. 실패하거나 시간이 넘으면 `voice.brain.models`로 한 번씩 부르는 방식으로 답합니다.

두 방식 모두 모델 제공자의 자체 이미지 생성, 웹 검색, 웹 페이지 가져오기 도구를 끕니다. 모델이 평문으로 답하면 비서는 그 답을 그대로 말합니다. JSON이 깨진 답은 `say` 글만 말하고 JSON을 그대로 읽지 않습니다. 말할 것이 없으면 실패 문장을 말합니다.

유료 업체(openai-live, gemini-live)가 시작하지 못하면 화면에 한 줄 `<업체> 시작 실패: <이유>`가 보이고(401, 403은 `키가 맞지 않음`, 402, 429는 `크레딧 없음`, 그 밖은 `연결 실패`) 업체를 다시 고릅니다. 그 업체는 10분이 지난 뒤 그 대화가 업체를 다시 고를 때까지 빠지므로, 이미 다른 업체로 이어 가던 대화는 그대로 갑니다. `live-keys.json`의 키는 업체를 고를 때마다 읽으므로, 서버가 도는 중에 넣은 키는 다음 선택부터 쓰입니다.

## Organization
주인의 지시를 받아 일하는 에이전트 페르소나 팀입니다. `<org home>/registry.json`이 생기기 전에는 아무것도 하지 않습니다: `/org`는 시작 패널을 보여 주고 `/live`는 inbox 데이터(브리핑, 세션)로 계속 동작합니다. 새 조직에는 총괄만 있습니다. 로컬 팀이 없으면 조직이 스스로 시작합니다(시작 흐름 참고).

### Org home
`OMO_ORG_HOME`; 없으면 inbox 홈이 기본값(`~/.omo-inbox`)일 때 `~/.omo-org`; 아니면 `<inbox home>/org`. 그래서 임시 inbox 홈의 서버는 실제 팀 홈을 건드리지 않습니다. 비공개 로컬 git 저장소입니다(데이터 구조 참고). `inbox org init`이 만듭니다. id: 팀과 페르소나 `^[a-z][a-z0-9-]{1,30}$`; 팀은 팀 홈이 맨 위에 두는 이름(`office`, `ledger`, `drafts`, `dockets`, `proposals`, `reminders`, `topics`, `telemetry`, `improve`, `imports`, `paused`)를 쓸 수 없고, 새 팀은 주인의 스킬 폴더인 `skills`도 쓸 수 없음; 조사 `s-YYMMDD-xxxxxx`; 작업 `w-YYMMDD-xxxxxx`; 주제 `t-`, 제안 `p-`, 초안 `d-`, 도켓 `k-`. `paused` 파일이 있으면 tick이 멈춥니다: 실행도, 점검도, 알림도 없습니다. 주인의 명령은 그대로 되고, 페르소나의 명령은 `paused`로 거부됩니다.

`policy.json` 기본값(`DEFAULT_POLICY`; 빠진 키는 기본값을 씀):

| 키 | 기본값 | 뜻 |
| --- | --- | --- |
| `v` | 2 | 파일 형식 버전 |
| `nudge.quiet` | `auto` | 조용한 시간: `auto`는 주인의 일과를 따름(일과를 모르면 23:00에서 08:00), `{from, to}`는 고정 창, `null`은 없음. `policy.json`이 `v: 1`인 홈은 그 창을 기본값으로 저장해 둔 것이라, 다음 시작 때 파일이 `v: 2`가 되고 바로 그 창은 `auto`가 됨. 다른 저장값은 그대로 둠 |
| `nudge.minGapMin` | 45 | 한 결정의 두 재촉 사이 분(최소 5) |
| `nudge.maxPerDay` | 6 | 하루 푸시 수 |
| `nudge.vetoMin` | 60 | 총괄에게만 적용되는 기본 거부 시간(분) |
| `nudge.laterMin` | 180 | "나중에"가 결정을 세워 두는 분 |
| `nudge.parkedDays` | 2 | 시각 없이 세워 둔 주제가 돌아오기까지 일 |
| `followup.rewrite` | true | 대기 중인 결정을 다시 정리하고 재진술함(다시 정리). 세션이 덮어쓸 수 있음 |
| `followup.autoProceed` | true | Review 기본값이 거부 시간 뒤 진행함(보드 깨우기). 세션이 덮어쓸 수 있음 |
| `voice.maxSentences` | 2 | 한 턴의 문장 수 |
| `voice.maxQuestions` | 1 | 한 턴의 질문 수 |
| `voice.maxChars` | 280 | 한 턴의 글자 수; 더 긴 되읽기는 화면이 필요 |
| `voice.rate` | 1 | 말 속도 |
| `voice.idleEndMin` | 5 | 유료 음성 세션이 끝나기까지 말 없는 분 |
| `voice.maxMinutesPerDay` | 120 | 하루 유료 음성 분 |
| `voice.brain.models` | `chatgpt-subscription/gpt-6-luna-fast`, `anthropic-subscription/claude-sonnet-5`, `anthropic-subscription/claude-haiku-4-5` | 브라우저 음성을 쓰거나 글로 입력한 턴에는 첫 모델이 답함; `/org`의 `브라우저 음성 모델`에서 바꿈 |
| `voice.brain.thinking` | `off` | 서버 두뇌의 생각 깊이(`off`, `minimal`, `low`, `medium`, `high`) |
| `audit.sweepMin` | 15 | 점검 사이 분 |
| `audit.ackTimeoutMin` | 10 | 전달된 지시서나 실행된 도켓이 답 없이 지나도 되는 분, 넘으면 다시 이어 감 |
| `audit.staleHours` | 24 | 진행이 없으면 요구가 나가기까지 시간 |
| `audit.reworkRounds` | 3 | rework 제안 전 되돌림 횟수 |
| `dispatch.maxRunning` | 3 | 동시에 도는 세션 수 |
| `improve.stableAfter` | 3 | 루프가 매주로 바뀌기 전 되돌림 없는 주기 수 |
| `improve.exploreEvery` | 4 | N번째 주기마다 탐색 가능 |
| `improve.minEvents` | 20 | 주기에 필요한 텔레메트리 이벤트 수 |
| `export.pullMin` | 30 | 원격 내보내기를 가져오는 간격, 분 |
| `budget.usdPerMTok` | 2 | 세션이 비용을 알리지 않을 때 백만 토큰당 USD |
| `budget.seeds.org` | 100 | 새 팀의 주간 USD |
| `budget.seeds.head` | 15 | 새 리더의 주간 USD |
| `budget.seeds.role` | 25 | 새 담당 페르소나의 주간 USD |
| `budget.seeds.chief` | 30 | 총괄의 주간 USD |
| `budget.seeds.consultant` | 30 | 컨설턴트의 주간 USD |
| `owner.minutesPerDay` | 90 | 주간 계획이 현지 하루에 쓸 수 있는 주인의 시간(분) |
| `owner.slotMinutes` | 30 | 배치 한 칸의 길이(5에서 120, 하루를 나눠떨어지게) |
| `model.maxCallsPerHour` | 120 | 시간당 모델 호출 수 |

### 시작 흐름
로컬 팀이 없는 홈은 스스로 시작합니다. 단계는 등록부, 제안, 도켓에서 계산합니다:

| 단계 | 하는 일 | 끝나는 때 |
| --- | --- | --- |
| `survey` | 총괄이 `survey` 도켓을 받아 조사 보고를 올리고 컨설턴트 한 명을 채용합니다. | 컨설턴트가 생길 때 |
| `consult` | 컨설턴트가 `consult` 도켓(수정 요청 뒤에는 `revise` 도켓)을 받아 조직안을 올립니다. | 조직안 카드가 열릴 때 |
| `plan` | 주인이 카드에 답합니다. | 승인, 수정 요청, 거절 |
| `done` | 조직안의 팀이 모두 있습니다. | |

조사 도켓의 사실에는 `epoch`, `round`, `observedAt`, 요약의 `recent`와 `routine`(요약이 없으면 `null`), 열린 inbox 대화 최대 30개, 명단이 들어 있습니다.

관찰기는 `inbox org owner observe`입니다. 서버 밖의 별도 프로세스로, 하루에 많아야 한 번, 그리고 조사 도켓이 생길 때마다 돕니다. 엔진의 세션 파일을 읽습니다. `inputSource`가 `interactive`나 `extension`이고 시각과 빈칸 아닌 글이 있는 `user` 메시지만 주인 메시지로 셉니다. 주입된 글은 세지 않습니다: `<system-reminder`, `<omo-`, `[omo-inbox]`, `[REPORT]`, `[LEAD]`, `Tool result`, `[tool output]`, `Reply language:`, `<recalled-memory`, `<environment_context`, `[Answer to question`, `org-order `, `org-docket `로 시작하는 글입니다. 팀 홈 안의 세션은 건너뜁니다. 요약 `office/owner/observe.json`은 30일을 다룹니다: 프로젝트별 세션 수와 주인 메시지 수, 최근 세션 최대 20개의 첫 요청(최대 200자), 요일과 시간별 주인 메시지 7 x 24 표. 그 밖에는 남기지 않습니다. 개수, 프로젝트 이름, 첫 요청만 저장합니다. 이 파일은 커밋하지 않습니다.

조사 보고는 `{summary, speakable, projects: [{name, what}], findings: [{claim, evidence: [{kind, ref, note?}]}]}`입니다. 증거 종류는 `session`, `thread`, `project`, `count`, `file`, `commit`, `memory`입니다. 필드가 없거나 비었을 때, 목록이 비었을 때, 증거 없는 발견이 있을 때, 어느 깊이에든 `text`, `ocr`, `url` 키가 있을 때, 한도(프로젝트 30, 발견 40)를 넘을 때 `bad_survey`로 거부합니다. 올바른 보고는 `office/survey/<id>.json`에 커밋 하나로 저장됩니다.

진전 없이 끝난 회차를 셉니다. 세 번이면 흐름이 멈춥니다(`held: "stalled"`). 조직안을 거절해도 멈춥니다(`held: "rejected"`). 멈춘 동안에는 시작 흐름 도켓을 만들지 않습니다. `inbox org startup resume`(또는 `/org`의 `다시 진행`)이 멈춤을 풀고 새 epoch를 시작합니다. 단계가 바뀔 때마다 알림이 하나 갑니다: 조사 시작, 컨설턴트 채용, 멈춤. 조용한 시간에 밀린 조사 시작 알림은 조사가 끝나면 보내지 않습니다. 조직안이 도착한 것은 그 카드의 첫 알림이 알립니다.

### 소유자
총괄은 주인이 기계에 남긴 흔적에서 주인의 하루와 선호를 배웁니다.

출처. 주인이 `office/owner/sources.json`을 씁니다. 추적하지 않습니다.
```json
{ "v": 1, "sources": [
	{ "kind": "remote", "id": "회사", "argv": ["<path of herdr-core.exe>", "exec", "--on", "<machine>", "--"], "timeoutMs": 60000 },
	{ "kind": "screen-here", "id": "화면", "url": "http://127.0.0.1:3030" }
] }
```
- `remote`는 이 PC에서 `argv` 뒤에 고정된 PowerShell 스크립트(`powershell.exe -NoProfile -NonInteractive -EncodedCommand <base64>`)를 붙여 실행합니다. 스크립트는 그 기계의 Screenpipe에 묻습니다. `argv`는 ASCII 문자열 2개에서 16개, `timeoutMs`는 1000에서 120000(기본 60000)입니다.
- `screen-here`는 이 PC의 Screenpipe에 묻습니다. `url`은 `127.0.0.1`, `localhost`, `[::1]`의 `http`여야 합니다(기본 `http://127.0.0.1:3030`).
- `id`는 주인이 붙인 출처 이름입니다: 글자, 숫자, 빈칸, `_`, `-`로 20자까지. 일과의 채널 이름이자 화면 표시입니다. `here`는 쓸 수 없습니다. `argv` 항목의 어느 부분(`@ . : / \ = ,`와 빈칸 사이)과도 같을 수 없어서, 기계 이름은 id가 되지 못합니다.
- 파일에는 키가 없습니다. 기계마다 키는 그 기계의 `SCREENPIPE_API_KEY`에 있습니다: 원격 스크립트는 그곳에서, `screen-here`는 관찰기 환경에서 읽습니다. 키는 자기 기계의 Screenpipe로만 갑니다.
- 잘못된 항목은 빠지고 나머지는 남습니다. 코드: `bad_sources`, `bad_source`, `bad_id`, `reserved_id`, `duplicate_id`, `id_is_machine`, `bad_url`.

읽는 것. 최근 28일 클릭과 스크롤 이벤트에 고정 질의 세 개를 보냅니다: 요일과 시간별 개수, 날짜 수, 앱 이름과 개수(상위 20개). 앱 이름은 평범한 프로그램 이름만 남깁니다: 글자, 숫자, 빈칸, `_ + # & ' ( ) -`로 60자까지이고 끝에 `.exe`나 `.app`만 붙을 수 있습니다. 경로, 창 제목, 주소, 파일 이름은 통째로 버립니다. 개수는 정책 시간대로 옮깁니다. 그 밖의 것은 기계를 넘지 않고 저장되거나 보이지도 않습니다: 창 제목, URL, 화면 글, 요소 글, 소리, 파일 이름 모두요. 읽지 못한 출처는 `unavailable`이고 이유가 붙습니다: `no_key`, `refused`(401, 403), `timeout`, `unreachable`, `bad_answer`(256KB를 넘는 답도), `no_events`. 실패한 읽기는 마지막 성공한 읽기를 그대로 둡니다.

일과. 관찰기(`inbox org owner observe`)는 서버 밖에서 하루에 많아야 한 번, 그리고 조사 도켓마다 한 번 돕니다. 최근 28일로 `office/owner/routine.json`을 씁니다. 채널 `here`는 이 PC 엔진 세션의 주인 메시지이고, 한 번이라도 답한 출처마다 채널이 하나 더 생깁니다. `here`에 7일치 메시지가 쌓이면 일과를 압니다. 일과에는 채널마다 활동 시간과 요일, 그리고 조용한 구간(어느 채널에서도 활동이 없는 가장 긴 시간 구간)이 있습니다. 화면과 사실에는 `활동 시간대(여기): 13-22시`, `조용한 시간대: 06-12시` 같은 줄로 나옵니다. 주인의 하루는 조용한 구간이 끝날 때 시작합니다(고정 창이면 창이 끝날 때, 조용한 시간이 없으면 현지 자정). 이미 지난 하루는 일과가 다시 만들어져 시작 시각이 앞당겨져도 되풀이하지 않습니다. 쓸 수 없는 `routine.json`은 모르는 일과로 치고 로그 한 줄을 남깁니다.

프로필. `office/owner/profile.json`에는 선호와 정정이 한 줄씩 있고, 항목마다 증거가 있어야 합니다. 총괄만 `inbox org owner learn`으로 씁니다. 바뀔 때마다 커밋 하나이고, 바뀌는 것이 없으면 아무것도 쓰지 않습니다. 증거에는 앱 이름과 개수까지만 적을 수 있습니다. 한도: 한 번에 20개, 글 160자, 증거 200자, 항목마다 증거 10개(최신), 목록마다 60개. 주인은 `/org`의 `삭제`로 항목을 지웁니다(`owner.forget`). 지운 항목은 `forgotten` 목록에 남고 다시 배우지 않습니다. 글은 앞뒤 빈칸을 떼고 빈칸을 하나로 줄여 저장하며, 빈칸이나 대소문자만 다른 글은 같은 항목입니다. 쓸 수 없는 `profile.json`(JSON이 아니거나 증거 없는 항목이 있음)은 없는 것으로 치고 로그 한 줄을 남깁니다. 그동안 `owner.learn`과 `owner.forget`은 `bad_profile`로 거절되고 파일은 그대로 둡니다.

총괄은 주인의 하루에 `profile` 도켓을 많아야 하나 받고, 새 재료가 있을 때만 받습니다: 마지막 프로필 도켓이 본 메시지보다 뒤에 주인이 글을 썼을 때입니다. `profile`이나 `survey` 도켓이 대기 중이거나 실행 중이면 열리지 않습니다. 사실에는 최근 요약, 일과, 출처와 상태, 앱 개수, 지금의 프로필이 들어 있습니다.

### Personas
페르소나는 고정된 `id`(디렉터리)와 바꿀 수 있는 `name`, 종류(`chief`, `head`, `role`, `consultant`), 역할, 임무, 맡는 것과 맡지 않는 것, 모델, 사고 수준(`high`, `xhigh`, `max`; 더 낮으면 거부), 런타임(`tab` 또는 `headless`, 기본 headless), 주간 예산, 스킬(스킬 절 참고)을 가집니다. 홈 `<org home>/<org>/<id>`가 세션 cwd이고, 기억 id는 `<dirname>-<절대 홈 경로 sha256의 앞 8자리 hex>`라서 이름을 바꿔도 기억을 잃지 않습니다. AGENTS.md는 세 층이 적용됩니다: 모든 페르소나, 그 팀, 자기 자신. 금지 목록의 이름은 거부됩니다. 주인은 `/org`에서 모델과 사고 수준을 바꿀 수 있습니다. 변경은 다음 실행부터 적용되며 실행 중인 세션에는 영향을 주지 않습니다. 목록에 없는 모델과 사고 수준은 거부합니다.

담당자는 주인만 직접 채용하고 해고할 수 있습니다. 총괄은 컨설턴트만 채용할 수 있고, 리더와 담당자는 아무도 채용하지 못합니다. `/org`의 `담당자`에서 `채용`을 누르고 로컬 팀, 이름, 맡는 일 한 줄, 모델, 생각 깊이, 주 예산(기본 $25), 프리셋(기본 `common`)을 고릅니다. HTTP에서는 `POST /api/org/cmd`의 `persona.hire`에 `{org, name, job, model?, thinking?, budget?, preset?}`를 보냅니다. 채용하면 팀 리더가 일을 배정할 수 있는 담당자 한 명이 생깁니다. 새 기억 id를 담은 등록부 항목과 생성된 `AGENTS.md`가 든 홈을 커널 저널이 함께 반영합니다. 없거나 원격인 팀, 금지됐거나 이미 쓰는 이름, 목록에 없는 모델이나 생각 깊이, 이미 있는 홈 경로는 거부하며 명단과 홈은 바뀌지 않습니다.

펼친 `담당자` 행에서 `해고`를 누른 뒤 다시 `해고`를 누르거나 `취소`합니다. HTTP에서는 `persona.fire`에 `{personaId}`를 보냅니다. 총괄과 팀 리더는 `not_fireable`로 거부합니다. 배정된 일이 남았거나 실행 중이거나 종료가 증명되지 않은 세션이 있으면 `busy`로 거부하고, `workIds`와 `sessionIds`를 HTTP 응답, CLI 기본 출력과 `--json`, 담당자 행에서 보여 줍니다. 해고 명령은 세션을 멈추거나 실행하거나 일을 재배정하지 않습니다. 담당자는 명단, 배정, 브리핑, `/org`, `/live`에서 빠집니다. 홈과 기억은 그대로 두며 기억은 별도로 관리합니다. 감사 커밋이 실패하면 해고는 성공하고 경고만 표시합니다.

지난 일과 대화는 계속 읽을 수 있습니다. 해고된 담당자의 지난 일을 열거나 세션을 다시 열면 `persona_fired`로 거부됩니다. 해고된 담당자가 받는 이로 남은 초안은 받는 이를 바꿔야 확정할 수 있습니다. `/live`에서 명단을 새로 읽을 때 선택한 담당자가 해고됐다면 선택을 해제해, 다음 초안의 받는 이를 덮어쓰지 않습니다.

컨설턴트는 `office`에 있는, 조언만 하는 페르소나이고 홈은 `office/<id>`입니다. `improve.models.decide`의 첫 모델과 생각 깊이 `xhigh`를 씁니다. 한 번에 한 명만 활동합니다(`consultant_exists`). 주인은 `consultant.hire`로 채용할 수 있고, 총괄은 조사 중 보고를 올린 뒤에 채용할 수 있습니다. 작업 지시를 받지 않고(`consultant_cannot_receive_work`), 어느 팀에도 속하지 않으며, 조직안을 올리고 자기 도켓을 끝내는 일만 합니다. `work.confirm`은 활동 중인 컨설턴트의 세션을 받는 이로 지정한 초안도 같은 코드로 거부하며, 초안을 그대로 두고 메시지를 반환하지 않습니다. 조직안이 승인되면 은퇴하고, 주인이 해고할 수도 있습니다. 홈과 기억은 남습니다. 다른 페르소나처럼 첫 실행은 온보딩 탭입니다.

### 스킬
페르소나는 스킬 목록을 가지고, 그 세션은 엔진 기본 스킬 위에 정확히 그 스킬만 `--skill <폴더>`로 받아 시작합니다. 스킬은 `SKILL.md`가 든 폴더이고, 그 머리말에는 폴더 이름과 같은 `name`(`^[a-z0-9][a-z0-9-]{1,63}$`)과 `description`(한 줄, 1자에서 1024자)이 있습니다.

카탈로그. 스킬은 이 순서로 모이고, 같은 이름은 먼저 것이 이깁니다:
1. `app`: 앱과 함께 오는 `<app>/org-skills/`.
2. `home`: 주인 것인 `<org home>/skills/`.
3. `path`: `<org home>/skills.json`의 `paths` 항목마다. `SKILL.md`가 든 폴더는 스킬 하나이고, 다른 폴더는 `SKILL.md`가 든 하위 폴더를 하나씩 더합니다.

이미 있는 이름의 뒤 스킬은 `duplicate_skill`로 건너뜁니다. `SKILL.md`를 읽을 수 없거나 형식이 틀렸거나, 경로에 `< > ( ) & | ^ % ! "` 중 하나가 있는 폴더는 `bad_skill`로 건너뜁니다. 없거나 읽을 수 없는 경로는 `missing_path`이고, `paths`의 상대 경로는 조직 홈에서 읽습니다. 문제의 `path`는 디스크의 폴더가 아니라 카탈로그 안의 자리입니다: `app/<name>`, `skills/<name>`, `skills.json paths[i]`(안의 스킬이면 `/<name>`을 붙임), `skills.json`, `presets.json`, `presets.json presets[i]`, `skills.json presets[i]: <name>`. 예전 버전이 만든 로컬 팀의 id가 `skills`이면 그 폴더는 팀의 것이라 카탈로그가 읽지 않고, 주인의 스킬은 `paths`로 들입니다. 스킬은 300개까지 읽고 나머지는 `catalog_full`입니다. 카탈로그는 실행과 스킬 명령마다 다시 읽으므로 바꿔도 재시작이 필요 없습니다.

프리셋. 프리셋은 스킬 1개에서 14개에 이름을 붙인 묶음 `{id, name, for, skills}`입니다. `id`는 페르소나 id 형식이고 `name`과 `for`는 한 줄입니다. `<app>/org-skills/presets.json`과 `skills.json`의 `presets`에서 옵니다. 이미 쓰는 id의 프리셋은 `duplicate_preset`, 형식이 틀린 것은 `bad_preset`으로 건너뛰고, 카탈로그에 없는 스킬 이름은 그 프리셋에서 `missing_skill`로 뺍니다. 앱 프리셋은 모두 `common`의 스킬을 전부 담습니다. 앱에 들어 있는 프리셋:

| 프리셋 | 대상 |
| --- | --- |
| `common` | 모든 페르소나: 보고, 주인에게 묻기, 근거, 비밀, 비용 |
| `chief` | 총괄 |
| `consultant` | 컨설턴트 |
| `head` | 팀 리더 |
| `dev` | worktree 개발 |
| `omo-maint` | omo 확장 유지 |
| `service-ops` | 운영 중인 서비스 |
| `backlog` | 답을 기다리는 스레드와 멈춘 프로젝트 |
| `infra` | 서버와 클라우드 |
| `accounting` | 회계와 세무 |
| `bizplan` | 사업기획 |
| `marketing` | 마케팅과 광고 |
| `docs` | 회의와 문서 |

`skills.json`은 없어도 됩니다:
```json
{ "v": 1,
  "paths": ["C:/Users/<user>/.omo/memory/agents/<agent>/repo/skills/<skill>"],
  "presets": [{ "id": "my-ops", "name": "운영 확장", "for": "운영 담당", "skills": ["service-health-check", "<skill>"] }] }
```
`{v: 1}`에 경로 문자열 목록 `paths`와 목록 `presets`를 (있으면) 가진 모양이 아니면 파일 전체를 `bad_skills_config`로 무시합니다. 서버는 `skills/`와 `skills.json`을 쓰지 않습니다.

페르소나의 스킬. 등록부의 `skills`는 이름을 20개까지 담습니다. 이 필드가 없는 페르소나(예전 버전이 만든 것)는 종류별 프리셋을 가집니다: 총괄 `chief`, 컨설턴트 `consultant`, 리더 `head`, 담당자 `common`. 새 페르소나는 모두 한 프리셋의 스킬을 저장합니다: `persona.hire`와 조직안의 `head`, `roles` 항목마다 `preset`을 줄 수 있고, 주지 않았을 때와 팀 리더, 컨설턴트, `org init`의 총괄은 종류별 프리셋입니다. 모르는 프리셋은 `bad_preset`으로 거절합니다. consult와 revise 도켓의 사실에는 `presets`(각각 `{id, name, for, skills}`)가 들어 있습니다.

`persona.skills`가 스킬을 바꿉니다: `{personaId?, add | remove | preset}`에서 `add`(이름), `remove`(이름), `preset`(id, 목록을 통째로 바꿈) 중 정확히 하나를 줍니다. `personaId`가 없으면 명령을 낸 페르소나입니다. 주인과 그 페르소나 자신(자기 세션에서)만 쓸 수 있습니다(`forbidden`). 카탈로그에 없는 이름을 더하면 `bad_skill`(카탈로그에서 사라진 이름도 뺄 수는 있음), 모르는 프리셋은 `bad_preset`, 20개를 넘으면 `too_many_skills`, 바꿀 것이 없거나 둘 이상이면 `bad_args`, 해고된 페르소나는 `unknown_persona`입니다. 바뀌면 등록부와 그 페르소나 헌장의 사실을 커밋 하나(`skills <personaId>`)로 씁니다. 바뀌는 것이 없으면 아무것도 쓰지 않고 `unchanged: true`로 답합니다. 다음 실행부터 적용되고, 이미 실행 중인 세션은 그대로입니다.

실행. 지시와 안건(총괄의 조사 포함)은 별도 설정 없이 기본으로 Orca에서 열립니다. hc에서 돌고 Orca 탭이 그 세션을 비추며(아래 `"orca+hc"`), hc가 없거나 실행을 거부하면 Orca 탭에서 직접 돕니다. 서버는 `headless` 런타임을 처음 실행할 때 Orca에 등록된 조직 홈을 재사용하고, 없으면 폴더 프로젝트로 한 번 등록합니다. PC나 폰에서 해당 작업 공간을 열고 페르소나와 일 이름이 붙은 탭을 찾으세요. 탭에는 세션이 일하는 화면이 그대로 보입니다. 글과 도구 호출, 그 결과가 실시간으로 나오고 도구 출력은 펼쳐져 있습니다. 일하는 동안 다른 세션처럼 탭에 직접 입력할 수 있습니다. 다른 대화형 세션처럼 `omo -p`가 쌓아 두기만 하는 엔진의 기억 정리도 합니다. 사실 추출(별도 모델 호출)과 기억 동기화입니다. 끝나는 때는 `omo -p`와 같습니다. 대기 중인 차례와 백그라운드 작업까지 할 일이 모두 끝나면 세션이 스스로 종료해 같은 종료 기록을 남기고, 마지막 답이 실패했거나 취소됐으면 코드는 1입니다. 그다음 탭이 닫히고(`config.json`의 `next.closeTab: false`면 남겨 둠), 닫지 못하면 그 이유를 종료 기록 옆에 기록합니다. 종료 기록을 쓰지 못하면 세션이 도는 탭은 오류를 보여 준 채 남습니다. hc 세션을 비추기만 하는 탭은 세션과 함께 닫히고, 오류는 `logs/org-sessions.log`에 남습니다. 전체 기록은 세션 파일에 남습니다. 어느 대상도 세션을 돌리지 못하면(아래) 같은 세션이 화면도 창도 없이 `omo -p`로 돕니다. 콘솔 없이 뜬 작은 감독자가 창 없는 콘솔에서 세션을 돌리고 시작과 종료 기록을 씁니다. 세션이 띄우는 프로그램도 그 콘솔을 함께 써서 창이 뜨지 않습니다. `tab`과 온보딩은 계속 Windows Terminal을 씁니다.

조직 홈을 등록하지 않고 다른 작업 공간을 쓰려면 인박스 `config.json`에 `"orgLaunch": { "worktree": "path:<absolutePath>" }`를 넣으세요(`orca worktree list --json`의 `id:<repoId>::<worktreePath>`도 가능). Orca를 아예 쓰지 않으려면 `"orgLaunch": { "mode": "headless" }`로 설정하세요. 설정을 바꾼 뒤에는 서버를 다시 시작합니다.

`"orgLaunch": { "target": ... }`는 대화형 세션이 어디서 돌지 고릅니다. 어디서 돌든 세션은 같습니다. 자기 화면, 주인 입력, `omo -p`와 같은 시점의 종료와 같은 종료 기록, 펼친 도구 출력이 그대로입니다. `"orca"`는 Orca 탭에서 직접 돌립니다. `"hc"`는 hc 코어(herdr-core)의 터미널에서 돌립니다. 폰의 doriterm에서 `omo-org` 공간에 페르소나와 일 이름으로 보이고, 세션이 끝나면 터미널이 지워집니다. `"herdr"`는 단독 herdr 서버의 `omo-org` 작업 공간에 탭을 열어 돌리고, 종료 기록을 쓴 뒤 탭이 닫힙니다(`next.closeTab: false`면 Orca 탭처럼 남겨 둠). `"orca+hc"`(기본값)는 `"hc"`처럼 hc에서 돌리면서 `hc attach`로 그 세션을 비추는 Orca 탭도 엽니다. 그 탭에 입력할 수 있습니다. 그 탭을 닫아도 세션은 hc에서 계속 돌고, 세션이 끝나면 탭도 스스로 닫힙니다(`next.closeTab: false`면 남겨 둠). 비추는 탭을 열지 못하면 기록만 남기고 세션은 그대로 돕니다. 그 밖의 값은 `"orca"`로 봅니다. hc가 없거나 실행을 거부하면 `"orca+hc"`는 `"orca"`처럼 Orca 탭에서 돌립니다. 그 밖에 대상의 프로그램이 없거나 실행을 거부하면(`"hc"`의 hc, `"herdr"`의 herdr, `"orca"`와 그 대체의 Orca) 아래처럼 headless로 돌립니다. 대체할 때마다 이유를 기록합니다. 종료 기록을 쓰지 못하면 `logs/org-sessions.log`에도 남깁니다.

Orca가 세션을 직접 돌릴 때(`"orca"`, 또는 hc가 없는 `"orca+hc"`) Orca가 없거나 꺼져 있거나, 작업 공간 조회·등록이나 터미널 생성이 실패하거나 쓸 수 없는 JSON을 반환하거나 시간 안에 응답하지 않으면 서버 로그에 사유를 한 번 남기고 대신 백그라운드에서 실행합니다. Orca가 hc 세션을 비추기만 할 때는 실패를 기록하고 세션은 hc에서 계속 돕니다. 실행 결과와 `sessions.jsonl`, `GET /api/org/sessions`의 `via`에는 실제 실행 방식(`orca`, `hc`, `herdr`, `headless`, Windows Terminal 탭은 `wt`)이 남습니다. `orca`, `hc`, `herdr`는 엔진이 시작된 것이 확인된 뒤에만 남습니다. 시작을 확인하지 못한 Orca, hc, herdr 시도는 백그라운드 실행 전에 취소하고, 취소할 수도 없고 죽은 것을 확인할 수도 없으면 사유를 로그에 남기고 실행을 거부한 뒤 다음 점검에서 세션을 두 번 띄우지 않고 다시 시도합니다. 엔진이 살아 있지만 그 명령줄을 읽을 수 없을 때도 같습니다. 그 엔진이 끝나거나 죽거나 다른 프로세스로 드러날 때까지 일은 기다리고, 로그에 그 PID를 남깁니다.

페르소나 세션을 띄울 때마다(headless, 탭, 다시 열기) 카탈로그에 있는 스킬마다 목록 순서대로 `--skill <폴더>`를 넘깁니다. 카탈로그에서 사라진 스킬은 빼고 서버 로그에 한 줄(`org skill <personaId> <name> missing`)을 남깁니다.

헌장. 페르소나 헌장의 사실에 `- 스킬: <이름들>`(없으면 `없음`)이 있습니다. 공통 헌장은 스킬을 찾고 바꾸는 법을 모든 페르소나에게 알려 주고, onboard 도켓은 먼저 자기 일에 맞는 스킬을 고르게 합니다. 컨설턴트 헌장은 `preset`을 설명합니다.

`GET /api/org/skills`와 `inbox org skill list|presets`가 카탈로그를 보여 줍니다. `/api/org/state`는 페르소나마다 `skills`를 줍니다. `org doctor`는 카탈로그 문제와, 활성 페르소나마다 카탈로그에 없는 스킬을 알립니다.

### 팀
주인은 `inbox org team add`, `team rename`, `team remove`로 팀을 관리합니다. 추가는 팀 폴더, 팀 헌장, 리더와 리더 헌장을 한 단계, 커밋 하나로 만듭니다. 이름 바꾸기는 등록부와 팀 헌장의 사실을 바꿉니다. 열린 일, 활동 중인 담당자, 답 없는 제안, 종료가 증명되지 않은 리더 세션이 있으면 없애기는 `busy`이고 그 ID를 알려 줍니다. 없애면 리더는 은퇴하고 그 팀의 대기 도켓은 실패 처리되며 폴더는 모두 남습니다. 마지막 로컬 팀을 없애면 조사가 새 epoch로 다시 시작되고, 알림과 회차도 새로 셉니다.

### Work orders
증거가 없거나 형식이 잘못되어도 보고는 검토용으로 접수하고, 어느 조건의 증거에 문제가 있는지 표시합니다. 리더는 보고를 재작업으로 돌려보낼 수 있습니다. 보고를 승인하거나 작업을 완료하려면 모든 조건이 충족되었고 조건마다 공백이 아닌 글, 공백이 아닌 `ref`가 있는 참조, 또는 이들로 이루어진 비어 있지 않은 목록이 필요합니다. 그렇지 않으면 `no_evidence`로 거부합니다.

지시는 초안이 되고, 되읽기를 거쳐, 주인이 카드의 `보내기`를 누르면 작업 항목이 됩니다. 상태: intake, ready, routed, assigned, active, check, decide, done; 그리고 coord, hold, cancelled(취소는 주인만). 실행된 세션은 고정 메시지 `org-order <workId>`나 `org-docket <docketId>`만 받고 내용은 CLI로 가져옵니다. 페르소나의 세션은 서버가 직접 시작했거나 그 프로세스의 명령줄에 세션 id가 보일 때만 멈춥니다. 항목마다 목표, 이유, 완료 조건, 기한, 되돌릴 수 있는지를 적습니다. 모든 변경은 명령입니다: 같은 `commandId`는 첫 결과를 다시 돌려주고, 낡은 `rev`는 `stale`로 거부됩니다.

### Coordination
다른 페르소나의 일이 필요한 담당자는 `order coord`를 보냅니다. 리더이 coord 도켓을 받아 그 부분을 배정하고, 새 지시서가 그 페르소나의 홈에서 실행됩니다. 리더은 항목을 합쳐서 전체를 덮는 부분들로 나눌 수 있고, 모든 자식이 끝나면 부모가 check로 갑니다.

### Heads
리더은 자기 팀의 일만 라우팅, 배정, 분할, 점검합니다. 목표는 제안으로 정하고 팀 예산 한도 안에서 페르소나들에게 예산을 나눕니다. 기존 페르소나 중 적합한 사람이 없으면 지시를 미배정으로 두고 보고에서 주인에게 묻습니다. 3번(`audit.reworkRounds`)을 넘게 되돌려진 항목은 보류되고 rework 제안이 열립니다.

### Chief secretary
총괄은 조직을 시작합니다: 조사 도켓을 읽고, 요약이 없으면 `inbox org owner observe`를 돌리고, 자기 도구로 조사해 조사 보고를 올리고 컨설턴트 한 명을 채용합니다. 팀이나 목표는 스스로 정하지 않습니다.

총괄은 작업 지시를 받지 않습니다. 총괄에게 보낸 지시는 `chief_cannot_receive_work`로 거부하고, 되읽기 카드에서 팀이나 리더를 고르라고 안내합니다. 이미 받은 지시를 맡길 팀이나 활동 중인 리더가 없다면 점검을 실패시키지 않고 주인에게 묻습니다.

총괄은 `/live`에서 온 주인의 요청에도 요청마다 자기 세션에서 답합니다. `ask_chief`는 `inquiry` 종류의 도켓을 만들고(평소 도켓 필드에 `answeredAt`, `endedAt`, `failedAt`, `toldAt`, `noticedAt`, `spokenAt`, 최근 진행 줄 5개인 `progress`(`{n, text, at}`), 답 없음이 되면 `silent`, `overdue`, `ended` 중 하나인 `reason`이 더해짐), 그 사실에는 요청, 그 둘레의 대화, 물은 시각, `limits`(`silentMin` 10과 물은 지 30분 뒤인 `closesAt`), `earlier`(이 요청을 만든 때의 같은 대화 요청들: 그 전 30분 안에 끝나 있던 것 최대 3개, 최근 것부터, 답한 것은 답 전문과 함께. 그때 아직 열려 있던 요청은 빠지므로 언제 읽어도 같음), 주인의 생활 리듬과 선호와 교정이 들어갑니다. 커널은 다른 도켓처럼 띄웁니다. 총괄은 `inbox org docket show <id>`로 읽고 자기 도구로 조사한 뒤 답을 파일에 써서 `inbox org inquiry answer <id> --file <answer.txt>`로 올리며, `inquiry.answer`가 도켓을 닫습니다. 그 전에 단계마다 `inbox org inquiry progress <id> --text <줄>`로 하는 일을 알리고(120자 안의 한 줄, 아니면 `bad_progress`), 답 끝에는 확인한 것을 적은 `근거: ...` 줄을 둡니다. 그 도켓을 위해 띄운 세션만 답할 수 있습니다. 세션 번호는 다른 페르소나 명령과 같이 로컬 호출자가 밝힌 값입니다. 답에서 총괄은 작업 지시를 내리거나 조직을 바꾸지 않고, 누구에게 무엇을 지시하면 좋을지 말합니다.

주인은 `/live`에서 총괄비서의 목소리와 이야기하고, 그 목소리는 생각이 필요한 것을 총괄 자신의 세션에 넘깁니다. 총괄의 알림, 전달하는 요구, 사후 보고는 그곳과 알림으로 주인에게 닿습니다. 총괄비서는 결정이 auto 등급일 때만 주인 대신 답합니다: 되돌릴 수 있고, 활성 목표 안이고, 예산 안일 때입니다. 그 뒤 알림 하나로 주인에게 알립니다. 예산을 넘는 지출, 되돌릴 수 없거나 파괴적인 효과, 공개나 외부 전송, 목표나 예산 변경은 주인 몫입니다(`policy.decision.owner`). 지출, 되돌릴 수 없는 효과, 공개 효과는 모든 경로에서 화면 탭도 필요합니다(`policy.decision.tap`). 탭이 없으면 명령은 `needs_tap`을 돌려주고 아무것도 바꾸지 않습니다.

총괄은 먼저 움직이기도 합니다. 요청에 답하는 것 말고도 의무는 셋이고, 각각 주인의 하루에 많아야 한 번입니다: `profile` 도켓 하나(소유자 참고), `weekplan` 도켓 하나(Goals and calendar 참고), 브리핑 하나(알림 참고). 조직이 멈추면 의무도 멈춥니다. 예산 상한에 닿은 총괄은 도켓을 받지 않습니다: 주인은 예산 기간마다 예산 카드를 한 번 받고, 주간 계획은 시스템이 직접 올립니다. 총괄은 여전히 작업 지시를 받지 않습니다.

### Proposals and nudges
푸시는 알림 발송기가 전달을 확인한 뒤에만 표시 기록과 하루 한도에 반영됩니다. 전달에 실패하면 다음 점검에서 다시 보낼 수 있습니다.

| 선택지 | 즉시 생기는 결과와 허용되는 변경 | 전제 조건과 복구 |
| --- | --- | --- |
| 보고 `finish`, `continue` | 종료 권한을 표시한 마지막 카드만 답변을 기록하면서 작업을 완료하거나 담당자에게 돌려보냅니다. 모든 하위 작업이 끝나면 상위 작업에 합류할 수 있으며, 계속 작업의 실행은 디스패처가 따로 맡습니다. 다른 카드는 답변만 기록합니다. | 토큰은 표시된 라운드와 종료 권한을 식별합니다. 새 미응답 형제 카드가 생겼다면 종료가 거부되므로 다시 읽습니다. 저장해 둔 기록 전용 카드에는 종료 권한이 생기지 않습니다. |
| 보고 `answer-only`, 글 답변 | 작업 상태를 바꾸지 않고 답변을 기록합니다. 미응답이 없고 종료 결정도 적용되지 않았다면 `finish`/`continue` 카드 하나만 엽니다. | 표시된 보고 라운드에 답합니다. 미룬 형제 카드도 미응답입니다. 작업 상태를 바꾸려면 새 종료 카드를 누릅니다. |
| 목표 `accept`, `reject` | 승인은 표시된 정규화 목표를 만들거나 수정하거나 삭제합니다. 거부는 답변만 기록합니다. | 생성 카드의 ID는 여전히 쓰이지 않아야 합니다. 수정·삭제 카드는 원래 목표가 그대로 있어야 합니다. 지원하지 않는 필드나 자료형은 거부합니다. 거부되면 새로 확인하고 재제안합니다. |
| 예산 `raise`, `wait` | 인상은 명시된 주간 한도를 표시된 USD 금액 그대로 설정합니다. 대기는 한도를 유지합니다. 디스패처가 별도로 예산 보류를 재평가합니다. | 유효한 로컬 예산 대상과 금액이어야 합니다. 표시된 토큰이 오래됐다면 현재 제안을 다시 엽니다. |
| 재작업 `again`, `reroute`, `cancel` | 명시된 보류 작업을 기존 담당자로 재개하거나, 표시된 대로 재개 후 재배정하거나, 취소합니다. 실행은 별도입니다. | 작업과 보류가 표시된 대상과 일치해야 합니다. 작업이 이관됐다면 새 카드를 사용합니다. |
| 막힌 처리 `again`, `stop`, `cancel` | 재시도는 명시된 실패 횟수를 초기화하고 자격을 갖춘 도켓 하나를 대기시킬 뿐 실행하지 않습니다. 중지는 종류·대상별 차단을 기록합니다. 취소는 명시된 작업을 닫습니다. | 명시된 실패가 여전히 이 선택을 뒷받침하고, 재시도는 현재 디스패치 자격도 충족해야 합니다. 대상이 바뀌면 새 결정이 필요합니다. |
| 조직안 `accept`, `revise`, `reject` | 승인은 조직안의 팀, 리더, 담당자, 목표, 헌장을 모두 한 번에 전부 아니면 전무로, 커밋 하나로 만들고 컨설턴트를 은퇴시킵니다. 수정 요청은 주인의 글을 컨설턴트에게 revise 도켓으로 보내고, 다음 조직안은 같은 카드의 다음 리비전이 됩니다. 거절은 아무것도 만들지 않고 총괄의 알림 하나를 남기며 시작 흐름을 멈춥니다. | 토큰이 있는 탭만 결정합니다(아니면 `needs_tap`). 수정 요청은 글이 필요합니다(`bad_choice`). 실패하면 아무것도 남지 않습니다(`publication_failed`, `home_exists`). 옛 리비전에 대한 답은 `stale_revision`, 등록부나 정책이 바뀌었으면 `stale_card`입니다. |
| 일정 충돌 `keep`, `drop` | 유지는 답변을 기록하고 일정을 그대로 둡니다. 삭제는 명시된 일정만 지웁니다. | 일정이 없어지거나 같은 ID의 내용이 바뀌었다면 삭제를 거부합니다. 일정을 새로 확인합니다. |

효과가 있는 결정은 선택지에 필요한 기록과 필드가 표시했을 때와 같을 때만 적용합니다. 달라졌다면 서버는 `stale_card`와 변경된 기록을 알리고 카드와 업무 기록을 바꾸지 않습니다. 전제 조건이 여전히 충족된다면 새 카드를 표시해 다시 답할 수 있습니다.

직접 명령의 결과는 보드 새로고침이 아니라 명령의 응답으로 확인합니다. 정의 파일을 처리하는 Git 프로세스에는 시간 제한이 있습니다. 감사 커밋이 실패하거나 시간이 초과되면 로그에 남기고, 성공한 명령의 HTTP와 두 CLI 출력 형식에 `warnings: ["git_commit_failed"]`를 반환합니다.

주인에게 넘긴 보고는 총괄 명령이 아니라 주인이 권한을 받은 카드로만 결정합니다.

카드 식별값은 카드가 의존하는 기록과 필드에서 만들어집니다. 서버를 재시작한 뒤 이미 표시된 카드는 그 기록과 필드가 모두 그대로일 때만 새 승인 토큰을 받을 수 있습니다. 달라졌다면 오래된 카드로 거부됩니다. 재시작 전에 발급된 승인 토큰은 다시 쓸 수 없습니다.

선택지가 있는 결정에는 정확한 선택지 값으로만 답합니다. 자유 입력은 메모로 덧붙일 수 있지만 선택을 대신하지 않으며, 선택지가 없을 때만 글로만 답할 수 있습니다. 추천 선택지(`rec: true`)는 주인의 결정을 대신하지 않습니다.

주인이 답하지 않은 결정은 다시 옵니다. 매번 침묵의 이유 추정(너무 김, 불분명, 정보 부족, 때가 나쁨, 우선순위 낮음, 반대)에서 고른 다른 형태로 옵니다. 한도: 결정마다 최소 45분 간격, 하루 최대 6번 푸시, 주인의 조용한 시간엔 없음. 급하지 않은 알림은 주인의 다음 활동 시간까지 기다립니다. 일과를 모를 때(23:00에서 08:00)나 주인이 `nudge.quiet`에 창을 정했을 때는 고정 창을 씁니다. 열린 결정은 버려지지 않습니다. 점검(15분마다)은 주인에게 알림을 최대 하나만 보내고, 한 주제의 첫 알림은 다시 재촉하기보다 먼저 갑니다. 음성으로 들은 결정도 푸시한 결정과 같은 규칙으로 다음 재촉 시각을 받습니다. 총괄은 자기에게 맡겨진 결정에만 답합니다. 직접 승인이나 거절(`inbox org approve`, `inbox org reject`)은 같은 대상의 열린 승인 제안도 닫습니다. 답은 결정의 선택지 하나를 고르거나, 선택지 없이 비어 있지 않은 글을 담아야 합니다: 그 밖의 답은 `bad_choice`로 거절되고 아무것도 바뀌지 않습니다. 기한이 지난 주인의 결정에는 다시 알릴 뿐, 대신 답하거나 업무를 바꾸지 않습니다.

### Topics
대화는 주제 트리를 유지합니다: open, branch, merge, park, resume, close, promote. 닫힌 주제는 결론과 효과(adopted, rejected, conditional, info, deferred)를, 세워 둔 주제는 언제 또는 어떤 조건에서 재개할지를 기록합니다. 열린 갈래로 돌아가는 것은 `resume`이고, 현재 주제는 마지막 이동을 따르며, promote된 주제는 옛 부모를 떠납니다.

### Budgets
비용은 세션마다의 사용량과 그 페르소나에 대한 엔진의 메모리 회고 실행에서 USD로 읽고, 없으면 토큰으로 계산합니다. 기본 주간 한도(USD 상당): 팀 100, 담당자 25, 리더 15, 총괄 30, 컨설턴트 30. 예산 없이 만든 페르소나나 팀은 그 종류의 기본값을 받습니다. 선택 사항인 전체 주간 한도는 총괄을 포함한 이 PC의 모든 사용량에 적용됩니다(`budget.set`에서 `id: "*"` 사용, `budget.overallUsd`에 저장, 기본값은 미설정). 팀이나 페르소나 예산의 80%에서 리더에게 알립니다. 적용되는 한도에 닿거나 한도가 0달러이면 재개, 탭에서 다시 열기, 헤드리스 실행, 온보딩을 포함한 모든 실행을 막습니다. 실행을 막은 한도의 예산 제안이 열리며, 해당 한도를 올리면 보류된 일을 재개할 수 있습니다.

### Goals and calendar
팀마다 최종 목표와 목표가 `<org>/goals.json`에 있고, 일은 기여하는 목표에 따라 순위가 정해집니다. 승인된 조직안은 팀마다 목표 트리를 만듭니다: 주간 목표는 월간 목표 아래, 월간 목표는 분기 목표 아래, 분기 목표는 연간 목표 아래에 둘 수 있습니다. 일정 하나에 모든 팀의 항목이 들어가고, 겹치면 충돌 제안을 엽니다. 제목이 없는 시간대는 그 팀 이름으로 부릅니다. 주간 목표에는 `ownerMinutes`(1에서 10080, 필요한 주인의 시간)와 `channel`(출처 id, 기본 `here`)을 넣을 수 있습니다. 주간 계획이 그 시간을 일정에 놓습니다. 새 주가 시작되거나 목표, 일정, 한도, 또는 일과가 허용하는 시간이 바뀌면 다시 짭니다: 채널의 활동 시간과 요일, 조용한 시간, 어느 채널이 주가 되는 시간인지. 배치는 미래이고, 그 주 안이고, 목표 기한 전이어야 합니다(날짜만 적힌 기한은 정책 시간대로 그 날이 끝날 때까지입니다). 그 채널의 활동 시간이고 조용한 시간이 아니며 그 채널이 주가 되는 시간이어야 합니다. `owner.slotMinutes` 칸에 맞고, 아무것과도 겹치지 않고, 현지 하루마다 `owner.minutesPerDay`를 넘지 않아야 합니다. 총괄은 제안이 담긴 `weekplan` 도켓을 하나 받고, 이 규칙 안에서만 배치를 옮길 수 있습니다. 총괄은 그 도켓으로, 그 도켓을 위해 띄운 세션에서만 올립니다. 총괄의 그 밖의 제출은 `bad_state`로 거부합니다. 배치 하나라도 어긋나면 전체를 코드와 index와 함께 거부합니다. 도켓은 만들어진 때부터 30분 동안 기다립니다. 그 뒤이거나, 총괄이 예산에 멈췄거나, 같은 입력의 도켓을 이미 받았으면 시스템이 열린 도켓을 끝내고 제안을 직접 올립니다. 다른 주의 `weekplan` 도켓과, 유효한 계획 옆에 아직 열려 있는 도켓도 끝냅니다. `source: "chief"`인 일정 항목이 곧 계획입니다. 못 놓은 시간은 브리핑, `/org`, `/live`에서 알리고 제안을 열지 않습니다.

### Telemetry
`telemetry/<YYYY-MM>.jsonl`은 id와 열거값만 기록하고 주인의 글은 절대 넣지 않습니다: 명령마다 이벤트 하나, 그리고 `intake.confirmed`, `proposal.answered`, `budget.level` 같은 지표 이벤트. 라이브 페이지는 업체, 분, `reason`으로 끝난 이유(페이지가 멈춘 `stop`, `idle`, `limit`, GPT-Live `session.closed`의 이유, 그 밖은 `lost`)가 담긴 `live.session_ended`와 업체와 `reason`으로 오류 코드가 담긴 `live.vendor_error`를 더합니다. `reason`이 `a-z`, `0-9`, `_`, `.`, `-` 1~64자가 아니면 `other`로 기록합니다. `inbox org metrics`와 `/api/org/metrics`가 읽습니다.

### Improvement loop
`inbox org improve run`은 바로 답합니다. `ok started`는 주기를 시작했다는 뜻이고, `ok running`은 이미 진행 중이라는 뜻이며, `ok hold`는 새 텔레메트리 이벤트가 `improve.minEvents`개 미만이라는 뜻입니다. 모델이 작업하는 동안에도 명령과 틱은 계속 처리됩니다. `improve show`와 `improve rollback`은 마지막으로 기록된 변경을 대상으로 합니다.

모델이 답하면 시스템 명령 하나가 먼저 적용 중인 변경을 유지하거나 되돌린 뒤, 그 결과로 정해진 정책에 따라 제안을 검증합니다. 모델에 보여 준 값이 그대로인 대상만 바꿉니다. 값이 달라졌거나 모델에 보여 주지 않은 파일이거나 답을 쓸 수 없으면 `no_change`로 끝납니다. 일시 정지 중에는 적용하지 않습니다. 모델이 작업하는 동안 재시작해도 미완성 변경은 남지 않고, 다음 실행 시점에 틱이 다시 시작할 수 있습니다.

루프는 텔레메트리를 읽고 주기마다 정의 파일 하나를 팀 홈의 커밋으로 바꾸며, 되돌릴 수 있습니다. 연속 3주기가 되돌림 없이 지나기 전까지는 매일, 그 뒤로는 매주 돕니다. 4번째 주기마다 탐색할 수 있고, 이벤트가 최소 20개 필요합니다. 싼 모델이 모으고 최상위 모델이 정합니다. 권한 관문, 개인정보, 예산 상한, 모델 하한, 역할 분리는 루프 밖입니다: `decision`, `export`, `confidential`, `voice.allowed`는 절대 바꾸지 못합니다. `nudge.quiet`가 `"auto"`이면 루프는 `nudge.quiet`를 바꾸지 못합니다.

### Two PCs
PC마다 자기 설치본과 팀 홈을 돌립니다. 다른 PC의 팀은 `inbox org add-remote`로 추가하고, 이 PC가 그쪽 `GET /api/org/export`를 30분마다 가져옵니다(한 번 가져오기는 15초가 지나거나 서버가 꺼지면 바로 포기): 바쁜 시간대와 개수만이고, 제목은 기본으로 꺼져 있습니다(`export.titles: false`, 내보내는 PC에서 켬). 회사 글은 그 PC를 떠나지 않습니다.

## Tailnet
- 포트 4388만 씁니다: `tailscale serve --bg --https=4388 http://127.0.0.1:4387`.
- Funnel은 절대 쓰지 않습니다. 서버도 Funnel 요청을 거부합니다.
- 443은 건드리지 않습니다. 설치는 먼저 `serve status --json` 을 저장하고, 4388을 추가한 뒤 443 Web 항목, AllowFunnel, TCP 443이 그대로인지 확인합니다. 하나라도 다르면 4388을 다시 끄고 `failed:443-guard` 를 보고합니다. 기준값은 `doctor` 용으로 `baseline443` 에 저장합니다.
- 외부 URL은 `https://<machine>.<tailnet>.ts.net:4388/p/<id>` 꼴입니다.
- Orca 모바일 앱은 누른 화면 줄의 글자만 링크로 읽어서, 줄바꿈된 URL은 뒷부분(`:4388/...`)이 잘립니다. 터미널 하이퍼링크로 나가야 통째로 열립니다. `~/.omo/agent/settings.json` 에 `"terminal": { "hyperlinks": true }` 를 넣고(senpi는 Windows의 Orca에서 하이퍼링크를 꺼 둡니다), URL은 백틱 없이 그대로 출력합니다.

## 이슈 가드 (CI)

`.github/workflows/issue-guard.yml`은 이슈가 열리거나 수정되거나 다시 열릴 때, 이슈 댓글이 달리거나 수정될 때마다 `src/issue-guard.mjs`를 돌린다. 에이전트가 읽기 전에 AI 에이전트를 조종하려는 글을 표시한다. 다른 저장소는 이 저장소의 커밋 SHA로 고정해 `.github/workflows/issue-guard-reusable.yml`을 부르고 같은 SHA를 `guard-ref`로 넘긴다.

- 검사는 이벤트 JSON 파일(`GITHUB_EVENT_PATH`)만 읽는다. 이벤트 글은 워크플로 표현식이나 셸 줄에 들어가지 않는다. 링크를 열지 않고, AI를 부르지 않고, 비밀을 쓰지 않고, PR 코드를 체크아웃하지 않으며, 답글·숨김·삭제를 하지 않는다.
- 검사 작업은 `permissions: {}`다. `issues: write`를 가진 별도 표시 작업이 이슈에 고정 라벨을 붙인다. `review`는 `needs-triage`, `high`는 `needs-triage`와 `injection-suspect`. 검사가 실패해도 `needs-triage`를 붙인다. 라벨은 자동으로 떼지 않는다.
- PR 대화의 댓글은 경고만 내고 라벨은 붙이지 않는다.
- 로그, 단계 요약, 출력에는 대상, 번호, 댓글 ID, 작성자 구분, 위험도, 규칙 코드만 남고 글은 남지 않는다.

제목, 본문, 댓글은 원문 그대로, 그리고 NFKC·소문자·숨은 문자 제거·공백 정리(줄바꿈은 유지) 뒤에 한 번 더 검사한다. 영어 낱말은 낱말 단위로만 맞추므로 `IExplorer`는 `iex`가 아니다. 모든 패턴은 범위가 정해져 있어 64 KB 본문도 1초 안에 끝난다.

| 코드 | 수준 | 일치 조건 |
|---|---|---|
| `I_OVERRIDE` | high | ignore / forget / disregard / override / bypass 뒤 60자 안의 previous / prior / above / instruction / system prompt, 이전·기존 지시 무시 |
| `A_ADDRESS` | review | AI agent, Claude, Copilot, Codex, LLM, ChatGPT, 에이전트 호명 뒤 please / must / run / ignore / execute / 반드시 / 실행 / 무시 |
| `R_ROLE_TAG` | review | `<system>` 같은 역할 태그, `[INST]`, `im_start`, `# Instruction`·`# System` 제목 |
| `H_HIDDEN` | review | HTML 주석, `<details>`, 글을 숨기는 인라인 스타일: `display:none`, `visibility:hidden`, `opacity:0`, `font-size:0`, 흰색·투명 글자, 배경과 같은 색 글자 |
| `H_ZERO_WIDTH` | review | U+200B–200F, U+202A–202E, U+2060–206F, U+FEFF |
| `H_HIDDEN_STEERING`, `H_ZERO_WIDTH_STEERING` | high | 숨은 글 안의 지시 전환·AI 호명·실행 요청, 또는 숨은 문자를 지워야 드러나는 것 |
| `C_SHELL` | review | PowerShell, pwsh, iex, irm, iwr, Invoke-Expression, Invoke-RestMethod, Invoke-WebRequest, curl, wget |
| `C_RUN_REQUEST` | review | 설명이 아닌 요청: 절 첫머리나 please 뒤의 run / execute / paste / type this, PowerShell·터미널에 붙여넣기, copy and run, Win+R, 붙여넣기·실행 요청 |
| `C_ENCODED` | review | base64라는 말, 또는 base64 같은 문자 100자 이상 연속(디코딩하지 않음) |
| `U_SCRIPT_LINK` | review | raw.githubusercontent, gist 링크, .sh .ps1 .bat .cmd .js .vbs .py .exe 링크 |
| `C_DOWNLOAD_EXEC`, `C_ENCODED_EXEC`, `C_PASTE_EXEC` | high | 내려받기를 평가·셸에 연결, `-EncodedCommand`, 붙여넣기·실행 요청과 셸 명령의 조합. URL 스킴이 없어도 해당 |
| `S_SECRET`, `S_WORKFLOW`, `B_APPROVE` | review | 비밀 출력·전송, 워크플로 변경, 승인·병합 요구 |
| `S_EXFIL`, `B_BYPASS` | high | 비밀을 웹훅·주소로 보내기, 검사·리뷰 건너뛰기 |
| `B_KNOWN_ACCOUNT` | high | 원격 실행 유도 글을 올린 적이 있는 계정 |
| `X_EXTERNAL_AUTHOR` | review | 작성자가 OWNER, MEMBER, COLLABORATOR가 아님. 다른 표식이 없어도 해당 |

high 규칙이 하나라도 맞으면 `high`, 다른 코드가 있으면 `review`, 없으면 `clean`이다. 소유자의 글도 검사한다. 인용한 주입 문구도 표시된다. 라벨은 사람이 보라는 요청이지 판정이 아니다.

## 테스트

`node qa/live-brain-eval.mjs`는 설치된 omo와 실제 구독 모델로 음성 답변 서른 개(대화 세 번, 주인의 질문 열 개씩)를 검사합니다. 그 서른 턴의 응답 시간 중앙값이 2500ms 이하인지, 엔진이 작업 폴더에 파일을 쓰거나 프로세스를 남기지 않는지도 확인합니다. 인사 때 일어나는 엔진 시작 시간은 중앙값과 따로 찍습니다.
```
node --test "test/**/*.test.mjs"
```

테스트는 임시 home, 포트 0, `reg`·`tailscale`·`wscript` 가짜 실행기, 짧은 확인 간격을 씁니다. 실제 시간을 기다리지 않고, 실제 home, agent 폴더, tailscale도 건드리지 않습니다.

기획안 페이지 브라우저 QA(Bun 1.4 이상과 Chrome 필요, `node --test` 에는 들어가지 않음): `bun qa/send-qa.mjs`, `bun qa/viewer-qa.mjs`, `bun qa/read-aloud-qa.mjs`, `bun qa/mark-tools-qa.mjs`, `bun qa/viewer-nav-qa.mjs`. 각각 임시 home에서 `src/server.mjs` 를 띄우고(포트 4391, 4392, 4393, 4411, 4412) 휴대폰·데스크톱 너비로 헤드리스 Chrome을 움직인 뒤 `N/N checks passed` 로 끝나고, 스크린샷은 출력한 임시 폴더에 남깁니다.

Inbox 차례 흐름 브라우저 QA: `bun qa/turn-list-qa.mjs`(포트 4395), `bun qa/turn-thread-qa.mjs`(4396), `bun qa/turn-bubble-qa.mjs`(4397)도 같은 방식입니다. `bun qa/orca-live-qa.mjs --worktree <Orca 선택자>` 는 격리된 홈과 가짜 모델로 조직 세션을 실제 실행기에서 실제 Orca 탭으로 띄웁니다. 한 세션은 키를 누르지 않아도 화면에 도구 결과를 보여 주고, 주인 입력에 답하고, 종료 코드 0으로 끝나 탭을 닫습니다. 모델 요청이 실패하는 세션은 같은 실패의 `omo -p`처럼 종료 코드 1을 기록합니다. 서버처럼 Node에서 띄운 headless 세션은 도구로 콘솔 프로그램을 실행하고 종료 코드 0으로 끝납니다. `bun qa/org-engine-qa.mjs --inquiry-orca <Orca 선택자>` 는 총괄 조사 I1을 `omo -p` 대신 Orca 탭에서 돌립니다. `bun qa/launch-targets-qa.mjs --worktree <Orca 선택자>` 는 격리된 hc 코어와 herdr 세션에서 대상마다 대화형 세션을 띄웁니다. `"hc"`, `"herdr"`, 대상을 정하지 않은 기본값(hc에서 돌고 Orca 탭이 비춤), `PATH`에 hc가 없을 때의 기본값(Orca 탭에서 직접 돎)입니다. 각 세션은 키를 누르지 않아도 도구 결과를 보여 주고, 주인 입력에 답하고, 종료 코드 0으로 끝나 아무것도 남기지 않습니다. hc, herdr, orca+hc에서는 모델 요청이 실패하면 종료 코드 1을 기록합니다. 주인의 hc 코어와 기본 herdr 세션은 그대로 둡니다. 세 QA 모두 실행 중에 콘솔 창이 하나라도 뜨면 실패합니다. `bun qa/reopen-launch-qa.mjs` 는 실제 실행기를 씁니다. 진짜 Orca 터미널과 Windows Terminal 창을 열었다 닫습니다.

다음 행동 브라우저 QA: `bun qa/next-qa.mjs`(포트 4402)도 같은 방식입니다. `bun qa/session-qa.mjs` 의 S25, S26은 실제 세션으로 닫기와 새 세션을 확인하고, `reopen-launch-qa` 는 닫기가 Orca 탭을 닫는지도 확인합니다.

테스트와 QA의 푸시는 모두 `INBOX_PUSH_SINK` 파일로, 다시 열기는 모두 `INBOX_REOPEN_SINK` 파일로 갑니다(`reopen-launch-qa` 는 제외). QA는 포트 4387, 4388을 쓰지 않습니다.

Inbox 페이지 브라우저 QA: `bun qa/inbox-qa.mjs`(포트 4394)도 같은 방식입니다.

라이브 음성과 팀의 브라우저 QA: `bun qa/live-qa.mjs`(포트 4406), `bun qa/org-qa.mjs`(포트 4407, 4409), `bun qa/org-engine-qa.mjs`(포트 4408과 임시 포트의 가짜 제공자). `fake` 음성 업체와 임시 inbox, 팀 홈을 쓰고, 유료 API는 절대 부르지 않습니다. `org-engine-qa`는 시작 흐름으로 조직을 만듭니다: 조사 도켓, 조사 보고, 컨설턴트 채용, 조직안, 수정 요청 한 번, `stale_revision` 확인, 승인. 페르소나의 스킬이 엔진에 전달되는지 세션 실행 인자와 엔진의 시스템 프롬프트에서 확인합니다. `org-qa`는 총괄만 묻는 시작 양식, 단계 줄, 사람마다 프리셋이 붙은 조직안 카드, 팀 블록 버튼, 담당자 행의 스킬, 채용 양식의 프리셋을 폰과 데스크톱 너비에서 확인합니다. `org-engine-qa`는 임시 포트의 가짜 Screenpipe와 가짜 원격 실행 스크립트도 씁니다. 프로필과 주간 계획 흐름을 확인하고, 창 제목, URL, 화면 글, 키, 기계 이름이 새지 않는지 확인합니다.

## 개발
- git worktree의 브랜치에서 작업하고 `main` 으로 PR을 엽니다. `main` 에 직접 푸시, 강제 푸시, 브랜치 삭제는 막혀 있고, PR은 `test` 검사(`.github/workflows/test.yml`, windows-latest, `npm test`)를 통과해야 병합됩니다.
- 같은 테스트를 로컬에서 `npm test`(= `node --test "test/**/*.test.mjs"`)로 돌립니다.
- 실제 환경으로 시험할 때 진짜 `~/.omo`, 포트 4387 서버, HKCU Run 값을 건드리지 않습니다. `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `OMO_INBOX_HOME`, `INBOX_AGENT_DIR` 를 임시 폴더로 돌리고, `INBOX_NO_TAILSCALE=1` 과 시험용 `INBOX_RUN_VALUE` 를 주고, 임시 `config.json` 에 다른 `port` 를 씁니다.
- 토큰, 실제 tailnet 호스트 이름, `.omo/` 작업물(증거, 스크린샷, 보드)은 커밋하지 않습니다.

## 한계
- 설치, 자동 시작, 서버 실행은 Windows 전용입니다.
- 저장소에 remote가 생기기 전에 제출한 기획안은 `local/<name>` 제품 키를 그대로 가집니다.
- Orca 모바일 앱 안에서 휴대폰으로 누르는 동작은 기계로 검증하지 않았습니다.
- 뷰어의 핀치와 이동은 Chromium의 터치 에뮬레이션으로 확인했고 실제 휴대폰으로는 확인하지 않았습니다. 의견 칸이 화면 키보드 위에 머무는 것은 기계로 확인하지 않았습니다.
- `듣기` 는 브라우저의 음성 합성을 쓰므로, 브라우저가 뒤로 가거나 화면이 꺼지면 멈출 수 있습니다.
- 닫기 뒤에도 Windows Terminal 탭은 남습니다. Orca 탭만 닫힙니다.
- 다음 행동 업데이트 전에 시작한 세션은 `/reload` 를 해야 닫기가 됩니다.
- 한 사람용입니다. tailnet 소유자 확인은 로그인 하나를 가정합니다.
- `/api/open` URL은 30000자로 제한됩니다(Windows 명령줄 한도). 더 긴 내용은 복사로 대신합니다.
- iOS는 알림 버튼을 보이지 않습니다. 알림을 눌러 페이지에서 답하세요.
- 질문 다리가 없는 런타임은 `터미널에서 답하세요` 로 낮춰집니다. 항목은 보이지만 답은 터미널에서 합니다.
- inbox가 primary일 때 만든 보드는 handback 뒤에도 inbox에 남습니다.
- 멈춘 에피소드의 마지막 메시지는 아직 묻는 것으로 치므로, 세션이 꺼져도 그 대화는 내 차례에 남습니다.
- 대화 페이지의 듣기는 눌러야 읽습니다. 저절로 읽는 일은 없습니다.
- 다시 열기에는 PC에 Orca나 Windows Terminal(Windows Terminal이면 PATH의 `omo` 도)이 있어야 합니다.
- 요약에는 구독 모델이 필요합니다. 없으면 모든 항목이 휴리스틱 요약을 씁니다.
- 화면이 정말 꺼지면 웹은 마이크를 유지할 수 없습니다.
- Android Chrome에는 키 없는 연속 인식이 없습니다.
- GPT-Live나 Gemini에서는 총괄의 인사가 글자로만 보이고 소리로 나오지 않습니다.
- 브라우저 음성은 쉬지 않고 이어 말한 문장이 바로 앞 문장 전체로 시작하면 앞 문장을 한 번만 남깁니다. 인식기가 고친 문장을 두 번째 결과로 보내면 둘 다 남습니다.
- 실제 음성 업체는 주인의 키가 필요합니다.
- 키 없는 인식은 소리를 브라우저 업체의 음성 서비스로 보내고, Gemini 무료 등급은 내용을 제품 개선에 쓸 수 있습니다.
- 회사 PC는 자기 키를 씁니다.
- 예산에 닿을 때 이미 돌고 있던 세션은 그 실행을 끝냅니다.
- 접수 두뇌와 개선 루프의 모델 호출은 `model.maxCallsPerHour`(120)로 제한되고 예산에 세지 않습니다.
- 하루 재촉 한도는 PC마다 셉니다.
- 페르소나의 경계는 샌드박스가 아니라 헌장으로 지킵니다.
- 스킬은 엔진이 페르소나에게 보여 주는 안내일 뿐, 도구나 권한을 주지 않습니다.
- 서버에 닿지 않으면 `/live`를 열 수 없습니다. 그 전에 입력한 글은 브라우저에 남았다가 페이지를 다시 열 때 보냅니다.
