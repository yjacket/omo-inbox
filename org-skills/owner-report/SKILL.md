---
name: owner-report
description: 소유자에게 올리는 보고(order report, 진행 메모)를 쓸 때 쓴다. 결론부터 짧게 쓰고, doneWhen 항목마다 충족 여부와 증거를 붙이고, 읽어 주는 speakable 규칙을 지키게 한다.
---
# 소유자 보고 쓰기

소유자가 한 번 읽고 바로 판단할 수 있는 보고를 쓰는 법이다. `inbox org order report <id> --file report.json`으로 내는 모든 보고에 쓴다.

## 언제
- 주문을 끝내거나 끝내지 못하고 세션을 마칠 때.
- `inbox org order progress`로 진행 메모를 남길 때.
- 화면이 바뀐 일을 보고할 때.

## 절차
1. 결론을 첫 문장에 쓴다. 됐는지, 안 됐는지, 무엇을 정해야 하는지.
2. `summary`는 한국어로 약 2000자 안에 쓴다. 넘치면 덜 중요한 배경부터 뺀다.
3. 처음 나오는 용어는 그 자리에서 한 줄로 풀어 쓴다. 예: "worktree(같은 저장소의 별도 작업 폴더)".
4. 막연한 말 대신 사실, 원인, 예측을 쓴다. "느려졌다"가 아니라 "응답 1.2초에서 3.4초로, 원인은 캐시 미적중, 고치면 1.5초 안팎 예상".
5. `doneWhen`은 주문의 완료 조건마다 한 항목씩 `{criterion, met, evidence}`로 쓴다. `criterion`은 `order show`의 `doneWhen` 글을 한 글자도 바꾸지 않고 옮긴다. 다르면 그 조건은 근거 없음으로 처리된다. `met`은 `true`/`false`, `evidence`는 글, `{ref}`, 또는 그 목록이다. 증거 형식:
   - 코드: `파일:줄`
   - 명령: 실행한 명령과 출력 끝 몇 줄
   - 커밋: 해시와 제목
   - 화면: 스크린샷 파일 경로
6. 직접 확인하지 못한 것은 "미확인"이라고 쓰고 이유를 붙인다. 확인한 것과 섞지 않는다.
7. 화면이 바뀌었으면 변경 전과 후 스크린샷을 둘 다 `evidence`에 경로로 넣는다. 찍는 법은 visual-qa 스킬을 따른다.
8. `speakable`을 쓴다. 소리 내어 읽히는 글이다.
   - 두 문장 안팎.
   - 질문은 많아야 하나.
   - 주소, 표, id, 경로, 해시를 넣지 않는다.
   - 비우면 보고가 `bad_report`로 거절된다.
9. 질문은 `asks`에 넣는다. 쓰는 법은 owner-ask 스킬을 따른다.
10. 진행 메모(`order progress --text`)는 한두 문장으로 쓴다. 지난 메모와 같은 상태면 새로 쓰지 않는다. 바뀐 것만 쓴다.

## 결과물
`report.json`:
```json
{
  "summary": "결론 한 문장. 이어서 사실, 원인, 예측.",
  "speakable": "로그인 오류를 고쳤고 테스트가 통과했습니다. 배포는 언제 할까요?",
  "evidence": ["src/auth.mjs:42", "node --test 출력: pass 18 fail 0", "shots/login-before.png", "shots/login-after.png"],
  "doneWhen": [{"criterion": "로그인 오류가 재현되지 않는다", "met": true, "evidence": ["shots/login-after.png", "node --test 출력: pass 18 fail 0"]}],
  "asks": []
}
```

## 하지 않는 것
- 소유자에게 직접 말을 걸지 않는다. 보고와 `asks`로만 전한다.
- 증거 없이 "완료"라고 쓰지 않는다.
- 미확인을 확인한 것처럼 쓰지 않는다.
- 비밀값, 내부 호스트명, 개인정보를 넣지 않는다(privacy-guard).
- 같은 진행 상태를 반복해서 올리지 않는다.

## 확인
- [ ] 첫 문장이 결론인가
- [ ] `summary`가 약 2000자 안인가
- [ ] 처음 나온 용어를 풀었나
- [ ] `doneWhen`의 `criterion`이 주문 글과 똑같고, 항목마다 `met`과 증거가 있나
- [ ] 미확인 항목을 따로 표시했나
- [ ] `speakable`이 두 문장 안팎, 질문 하나 이하, 주소나 id 없음인가
- [ ] 화면이 바뀌었으면 전후 스크린샷 경로가 있나
