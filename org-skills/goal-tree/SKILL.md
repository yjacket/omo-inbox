---
name: goal-tree
description: 연/분기/월/주 목표를 계층으로 설계하고, 가중치와 달성 기준과 기한을 정할 때 쓴다. 컨설턴트가 조직안의 goals를 작성할 때 필요하다.
---
# 목표 트리 설계

조직안에 넣을 목표를 계층 구조로 만든다. 각 목표에 기간, 가중치, 달성 기준, 기한을 붙인다.

## 언제

- consult 안건에서 조직안의 `goals` 배열을 작성할 때.
- revise 안건에서 소유자가 목표를 고쳐 달라고 했을 때.

## 절차

1. 안건의 사실에서 `seeds`, `limits`, `models`를 읽는다.
2. 조사 보고의 `findings`와 `projects`에서 팀이 받드는 최종 목표(`finalGoals`)를 뽑는다.
3. 기간별 목표를 아래 계층으로 잡는다.
   - `year`: 선택. 연간 큰 방향.
   - `quarter`: 분기. `parent`는 year의 id이거나 null.
   - `month`: 월. `parent`는 같은 팀 quarter의 id.
   - `week`: 주. `parent`는 같은 팀 month의 id.
4. 각 목표의 필드를 채운다.
   - `id`: 짧은 ASCII 슬러그. 팀 안에서 고유.
   - `period`: `year`, `quarter`, `month`, `week` 중 하나.
   - `title`: 한 줄 한국어 제목.
   - `weight`: 1~5 정수. 5가 가장 중요.
   - `parent`: 같은 팀 상위 목표의 id. 최상위면 null.
   - `target`: 달성 여부를 판정할 수 있는 기준 문자열 또는 null.
   - `due`: `YYYY-MM-DD` 또는 null.
5. `target` 작성 규칙:
   - 숫자, 날짜, 상태 중 하나로 쓴다.
   - 좋은 예: `MAU 500 이상`, `2027-03-31까지 출시`, `CI 전체 통과 상태`.
   - 나쁜 예: `잘 되게 한다`, `개선`, `최대한 빨리`.
6. `week` 목표에서 소유자 시간이 필요하면 `ownerMinutes`(분)를 넣는다.
   - 안건 `owner.channels`에서 맞는 채널을 골라 `channel`에 적는다.
   - 소유자 시간을 아낀다. 대리할 수 있는 일에는 넣지 않는다.
7. 리더와 담당자 예산의 합이 팀 예산을 넘지 않는지 확인한다.
8. 조직안 전체를 `inbox org plan propose --file <file>`로 제출한다.
9. 거절되면 지목된 필드를 고쳐 다시 제출한다.

## 결과물

- 조직안 `goals` 배열: `[{id, period, title, weight, parent, target, due, ownerMinutes?, channel?}]`.
- 주 목표는 월 아래, 월은 분기 아래, 분기는 필요할 때 연 아래에 놓인다.

## 하지 않는 것

- 팀 구성이나 담당자 배정은 이 스킬의 범위가 아니다.
- 목표를 직접 등록하지 않는다. 조직안에 넣어서 제출한다.
- `target` 없이 모호한 목표를 만들지 않는다.
- 소유자 시간을 월/분기/연 목표에 넣지 않는다. 주 목표에만 넣는다.

## 확인

- [ ] 모든 주 목표에 month `parent`가 있다.
- [ ] 모든 월 목표에 quarter `parent`가 있다.
- [ ] `weight`가 1~5 범위 정수다.
- [ ] `target`이 숫자, 날짜, 상태 중 하나로 판정 가능하다.
- [ ] `due`가 `YYYY-MM-DD` 형식이거나 null이다.
- [ ] `ownerMinutes`와 `channel`은 주 목표에만 있다.
- [ ] `channel`이 안건 `owner.channels`에 있는 값이다.
- [ ] 같은 팀 안에서 목표 id가 겹치지 않는다.
