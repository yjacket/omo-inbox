---
name: coord-handling
description: 헤드가 coord 도킷을 받았을 때 쓴다. 담당자가 다른 페르소나의 일이 필요하다고 보낸 요청을 읽고, 맞는 페르소나에게 배정하거나 나누고, 결과를 요청자에게 이어 주고, 맞는 사람이 없으면 소유자에게 묻는다.
---
# 협업 요청 처리

담당자가 자기 `owns` 밖의 일이 필요해 `order coord`를 보냈을 때 헤드가 그 부분을 맡길 사람을 찾고 결과를 다시 잇는 절차다.

## 언제

- 세션이 `org-docket <docketId>`로 시작했고 도킷 종류가 coord일 때.

## 절차

1. `inbox org docket show <id>`로 도킷을 읽는다. 요청한 일(`workId`), 요청자, `need`, `reason`을 확인한다.
2. `inbox org order show <workId>`로 원래 일의 목표, 마감, 되돌릴 수 있는지를 본다. 필요한 부분이 원래 일의 마감 안에 와야 하는지 정한다.
3. 일은 지금 `coord` 상태다. `assign`이나 `split`을 해야 이 상태를 벗어난다. 도킷만 닫으면 일이 멈춘 채 남는다.
4. `need`가 정말 요청자의 `owns` 밖인지 본다. 안이면 `inbox org assign <workId> --to <요청자 personaId>`로 요청자에게 되돌린다.
5. 팀 페르소나들의 `owns`를 `need`와 맞춰 가장 가까운 한 명을 고른다. 다른 팀 사람은 배정할 수 없다(`bad_assignee`).
6. 남은 일 전체를 그 사람이 끝낼 수 있으면 `inbox org assign <workId> --to <personaId> --goal <goalId>`로 일 자체를 넘긴다. 목표는 원래 일의 목표를 쓴다.
7. 필요한 부분만 떼어야 하면 `inbox org split <workId> --file children.json --json`으로 나눈다.
   - 자식 필드: `title`, `body`, `why`, `doneWhen`, `due`, `reversible`, `covers`(부모 `doneWhen` 항목 문장).
   - 부모의 `doneWhen` 항목은 모두 어느 자식의 `covers`에 들어가야 한다. 빠지면 `bad_split`이다.
   - 보통 둘로 나눈다: `need` 부분(도울 사람)과 나머지(요청자). 나머지 자식의 `body`에 앞 자식 id와 결과가 놓일 곳(파일, 브랜치, 값)을 적는다. 결과는 이렇게 요청자에게 이어진다.
   - `--json` 출력의 `children`에서 자식 id를 읽고 자식마다 `inbox org assign <childId> --to <personaId> --goal <goalId>`로 배정한다.
   - 부모는 자식이 모두 done이면 check로 온다.
8. 맞는 사람이 팀에 없으면 요청자에게 되돌려 배정한다. 요청자는 그 부분을 보고의 `asks`로 소유자에게 묻는다(권장안: 사람 추가 또는 범위 빼기, 답이 없으면 그 부분만 멈춤). `docket done --ask`는 route 도킷에만 쓸 수 있다.
9. `inbox org docket done <id> --note "<need, 고른 사람과 이유, 결과가 돌아가는 길>"`로 닫는다.

## 결과물

- `assign` 한 번, 또는 `split` 한 번과 자식별 `assign`.
- 도킷 메모: need, 고른 페르소나와 이유, 결과가 요청자에게 돌아가는 경로.

## 하지 않는 것

- 헤드가 그 부분을 직접 구현, 조사, 브라우징하지 않는다.
- 다른 팀 페르소나에게 배정하려 하지 않는다. 다른 팀 일이면 8번처럼 요청자가 `asks`로 묻게 한다.
- 새 사람을 뽑거나(`hire`) 예산을 늘리지 않는다. 소유자의 결정이다.
- 맞지 않는 사람에게 억지로 맡기지 않는다.
- 돈, 되돌릴 수 없는 일, 외부로 나가는 일을 coord로 넘겨 승인 없이 실행되게 하지 않는다.

## 확인

- [ ] need와 reason을 읽고 정말 `owns` 밖인지 확인했다.
- [ ] 고른 페르소나의 `owns`가 need와 맞는다.
- [ ] split이면 자식들이 need 전체를 덮는다.
- [ ] 일이 `coord` 상태에 남지 않았다(`inbox org order show <workId>`).
- [ ] split이면 결과 위치가 요청자 자식의 `body`에 있고 자식마다 배정했다.
- [ ] 도킷을 `--note`와 함께 닫았다.
