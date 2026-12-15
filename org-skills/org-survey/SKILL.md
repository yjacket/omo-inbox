---
name: org-survey
description: 총괄이 survey 안건을 받아 소유자의 최근 일과 프로젝트를 조사하고, 근거 붙은 시작 조사 보고를 올린 뒤 컨설턴트를 채용할 때 쓴다. 팀과 목표는 정하지 않는다.
---
# 시작 조사

survey 안건으로 소유자가 요즘 무엇을 하는지 사실과 근거로 정리한다. 이 보고가 컨설턴트 조직안의 바탕이 된다.

## 언제
- 세션 첫 메시지가 `org-docket <docketId>`이고 안건 종류가 survey일 때.
- 조직을 처음 세우거나 다시 조사하라는 안건이 왔을 때.

## 절차
1. `inbox org docket show <id>`로 안건을 읽는다.
2. `recent`가 null이면 `inbox org owner observe`를 실행하고 안건을 다시 읽는다. 그래도 비어 있으면 그 사실을 `summary`에 적는다.
3. coding-agent-sessions 스킬로 최근 세션을 훑는다. 프로젝트별로 무엇을 만들고 고쳤는지, 소유자가 직접 한 말이 무엇인지 본다.
4. 안건에 딸린 스레드를 읽는다. `inbox threads`로 열린 스레드도 확인한다.
5. 주장마다 근거를 모은다. 세션 id, 스레드, 프로젝트 이름, 횟수, 파일 경로, 커밋, 메모리 중 하나로 가리킨다. 빈 검색 결과는 인코딩과 종료 코드를 확인한 뒤에만 "없음"으로 쓴다.
6. 보고 파일을 쓴다.
   ```json
   {"summary": "...", "speakable": "...",
    "projects": [{"name": "...", "what": "..."}],
    "findings": [{"claim": "...", "evidence": [{"kind": "session", "ref": "...", "note": "..."}]}]}
   ```
7. `inbox org survey report --file report.json`으로 올린다. `bad_survey`로 거절되면 빈 필드, 빈 목록, 근거 없는 발견, 금지 키, 한도 초과를 차례로 찾아 고치고 다시 올린다.
8. `inbox org consultant hire --name <이름>`으로 컨설턴트 한 명을 채용한다.
9. `inbox org docket done <id>`로 끝낸다.

## 결과물
- 보고 파일 하나. 한도는 `summary` 2000자, `speakable` 400자, `projects` 30개, `findings` 40개.
- 근거의 `kind`는 `session`, `thread`, `project`, `count`, `file`, `commit`, `memory` 중 하나다.
- `summary`는 결론부터. 처음 나오는 용어는 짧게 풀어 쓴다.
- `speakable`은 두 문장 안팎, 주소와 id 없이 소리 내어 읽을 수 있게.
- 채용된 컨설턴트 한 명.

## 하지 않는 것
- 어느 깊이에도 `text`, `ocr`, `url` 키를 쓰지 않는다.
- 화면 근거는 앱 이름과 횟수만. 창 제목, 주소, 화면 글, 음성 받아쓰기, 파일 이름은 옮기지 않는다.
- 화면 소스와 소스 설정 파일을 직접 읽지 않는다.
- 팀, 목표, 예산을 정하지 않는다. 조직안은 컨설턴트 몫이다.
- 컨설턴트 말고 다른 사람을 채용하지 않는다.
- 근거 없는 추측을 `findings`에 넣지 않는다.

## 확인
- [ ] `recent`가 null이었다면 `owner observe` 후 다시 읽었다.
- [ ] `findings`의 주장마다 근거가 하나 이상 있다.
- [ ] `kind` 값이 허용 목록 안에 있고 금지 키가 없다.
- [ ] 글자 수와 개수 한도를 지켰다.
- [ ] `survey report`가 `ok <surveyId>`를 출력했다.
- [ ] `consultant hire`가 `ok <personaId>`를 출력했다.
- [ ] `docket done`으로 안건을 닫았다.
