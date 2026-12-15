---
name: work-routing
description: route 안건을 처리할 때 쓴다. 리더가 넘어온 일을 담당자에게 배정하거나 나눠서 맡긴다.
---
# 일 배정

리더가 route 안건으로 넘어온 일을 알맞은 담당자에게 배정한다. 큰 일은 나눈다.

## 언제

- route 안건을 받았을 때.
- coord 안건에서 다른 담당자에게 재배정할 때.

## 절차

1. `inbox org docket show <id>`로 안건을 읽는다.
2. 안건의 일 내용, 목표, 기한을 파악한다.
3. 담당자 목록에서 `owns`가 맞는 사람을 찾는다.
   - 소유자가 담당자를 지목했으면 그 사람에게 맡긴다.
   - 지목된 담당자가 맡을 수 없는 일이면(`owns` 밖, `budgetLevel`이 `stop`, 해고됨) 다른 담당자에게 맡기고, 안건을 끝낼 때 `--note`에 이유를 남긴다.
4. 맞는 담당자가 있으면 배정한다.
   - `inbox org assign <workId> --to <personaId> --goal <goalId>`
   - 이 일이 받드는 목표가 있으면 `--goal`에 그 목표를 적는다.
5. 일이 커서 한 사람이 하기 어려우면 나눈다.
   - `inbox org split <workId> --file children.json`
   - `children.json`은 자식 배열이다. 자식마다 `{title, body, doneWhen, covers, due?, why?}`. `covers`에는 그 자식이 맡는 부모의 `doneWhen` 글을 그대로 적는다.
   - 부모의 `doneWhen` 항목은 모두 어느 자식의 `covers`에 있어야 한다. 빠지면 `bad_split`.
   - 자식 id는 `--json`을 붙여 실행하면 결과의 `children`에 나온다. 각 자식을 `assign`으로 알맞은 담당자에게 맡긴다. 부모는 자식이 모두 끝나면 check로 간다.
6. 기존 담당자 중 맞는 사람이 없으면 배정하지 않고 `inbox org docket done <id> --ask "<질문>"`으로 소유자에게 묻는다. 질문은 owner-ask 형식으로 한 줄에 쓴다. 이 명령이 안건을 닫는다.
7. 배정하거나 나눴으면 `inbox org docket done <id>`로 끝낸다. 지목된 담당자를 바꿨으면 `--note "<이유>"`를 붙인다.

## 결과물

- 배정: `inbox org assign` 실행 완료.
- 또는 나누기: `inbox org split` 실행 뒤 각 자식 배정 완료.
- 또는 질문: 맞는 사람이 없을 때 `--ask`로 소유자에게 질문.

## 하지 않는 것

- 리더가 직접 일을 구현하거나 조사하거나 브라우저를 열지 않는다.
- 일을 빼먹지 않는다. 넘어온 일은 전부 배정하거나 나누거나 질문한다.
- 담당자가 없는데 임의로 만들지 않는다. 채용은 소유자만 한다.
- 다른 팀의 일을 맡기거나 나누지 않는다.
- 일의 내용을 바꾸지 않는다.

## 확인

- [ ] 안건의 모든 일이 배정됐거나, 나눠져서 각각 배정됐거나, 소유자에게 질문이 갔다.
- [ ] 나눈 경우 부모의 `doneWhen`이 모두 자식의 `covers`에 있고, 자식마다 담당자가 있다.
- [ ] 배정할 때 `--goal`에 맞는 목표를 적었다.
- [ ] 지목된 담당자를 우선했고, 변경 시 이유를 남겼다.
- [ ] `inbox org docket done <id>`를 실행했다.
