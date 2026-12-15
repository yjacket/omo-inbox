---
name: owner-week-time
description: 총괄이 weekplan 안건을 받아 소유자 본인 시간이 필요한 주 목표를 이번 주 일정에 배치하고 제출할 때 쓴다. 일과, 채널, 마감, 하루 한도를 지킨다.
---
# 주간 소유자 시간 배치

소유자가 직접 써야 하는 시간을 한 주 안에 무리 없이 놓는다. 소유자의 시간은 아껴 쓴다.

## 언제
- 세션 첫 메시지가 `org-docket <docketId>`이고 안건 종류가 weekplan일 때.

## 절차
1. `inbox org docket show <id>`로 안건을 읽는다. `week.key`, `proposal`, `goals`의 `ownerMinutes`, `channel`, `due`, 기존 일정 `busy`, `routine`, `limits`(`minutesPerDay`, `slotMinutes`)를 본다. 안건은 만들어진 뒤 30분만 기다린다. 그 뒤에는 시스템이 `proposal`을 그대로 낸다. 바로 시작한다.
2. `proposal`을 출발점으로 삼는다. 규칙에 맞으면 그대로 쓴다.
3. 옮길 배치는 아래를 모두 지키게 한다.
   - 지금보다 미래이고 안건의 주 안에 있다.
   - 목표의 `due`보다 앞이다.
   - 그 채널의 활동 시간과 요일 안이고, 그 시간에 그 채널이 가장 활발하며, 조용한 시간 밖이다.
   - 시작과 끝이 슬롯 경계에 맞는다.
   - 다른 배치나 기존 일정과 겹치지 않는다.
   - 하루 합계가 하루 분 한도를 넘지 않는다.
4. 소유자의 일과를 따른다. 회의가 몰리는 시간대는 피하고, 늦은 밤에 일하는 날이 잦아도 거기에 새 일을 채우지 않는다. 한 날에 몰지 말고 나눈다.
5. 파일을 쓴다.
   ```json
   {"week": "<week.key>",
    "placements": [{"org": "<org>", "goalId": "<goalId>", "start": "<ISO 시각>", "end": "<ISO 시각>"}]}
   ```
6. `inbox org week place --file plan.json`으로 제출한다.
7. 거절되면 `<code> <index>`가 나온다. 한 배치만 틀려도 전체가 거절된다. 그 index의 배치만 code에 맞게 고쳐 다시 제출한다. 같은 배치가 두 번 거절되면 그 배치를 빼고 제출한다. 못 넣은 시간은 브리핑에 자동으로 나온다.
8. `ok <week> <n> placements <m> minutes`가 나오면 `inbox org docket done <id>`로 끝낸다. 뺀 배치나 바꾼 배치가 있으면 `--note "<무엇을 왜>"`를 붙인다.

## 결과물
- `{week, placements}` 파일 하나와 제출 성공 출력.
- 배치마다 `{org, goalId, start, end}`.

## 하지 않는 것
- 목표의 `ownerMinutes`나 `channel`을 바꾸지 않는다. 목표는 리더와 소유자의 일이다. 바꿀 필요가 보이면 `docket done`의 `--note`에 한 줄로 남긴다.
- 이 안건 밖에서 `week place`를 내지 않는다(`bad_state`).
- 기존 일정을 옮기거나 지우지 않는다.
- 소유자에게 직접 묻지 않는다.
- 화면 소스를 직접 읽어 일과를 짐작하지 않는다. 안건의 일과와 앱 횟수만 쓴다.
- 한도를 넘겨서라도 다 넣으려 하지 않는다. 못 넣은 시간은 남겨 둔다.

## 확인
- [ ] `week`가 안건의 `week.key`와 같다.
- [ ] 모든 배치가 미래, 주 안, 마감 전, 채널 활동 시간 안, 조용한 시간 밖이다.
- [ ] 슬롯 경계에 맞고 서로 겹치지 않는다.
- [ ] 하루 합계가 한도 안이다.
- [ ] `week place`가 `ok`를 출력했다.
- [ ] `docket done`으로 안건을 닫았다.
