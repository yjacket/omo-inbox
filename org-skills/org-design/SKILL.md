---
name: org-design
description: 컨설턴트가 consult 도켓을 받아 조직안을 설계할 때 쓴다. 겹치지 않는 팀, 최소 인원, 예산 배분, 사람마다 맞는 preset 고르기, 목표 연결, 제출과 거절 대응까지 다룬다.
---
# 조직안 설계

consult 도켓의 사실로 팀, 사람, 예산, 목표를 담은 조직안을 만들어 `inbox org plan propose`로 낸다.

## 언제
- 세션이 `org-docket <docketId>`로 시작했고 도켓 종류가 consult일 때.
- revise 도켓은 plan-revise를 쓴다. 설계 원칙은 여기 것을 따른다.

## 절차
1. `inbox org docket show <id>`로 사실을 읽는다.
   - survey: 프로젝트(`projects`)와 발견(`findings`). 설계의 근거다.
   - models: 고를 수 있는 모델과 thinking 수준(high, xhigh, max).
   - limits: 팀 최대 8, 팀당 역할 최대 10, 팀당 목표 최대 30, 이름 40자, job 120자, mission 400자, summary 600자, finalGoals 최대 5개.
   - seeds: 기본 주간 예산(리더가 예산을 비우면 `seeds.head`).
   - presets: `{id, name, for, skills}` 목록.
   - registry: 이미 있는 팀과 사람, 금지 이름 `bannedNames`.
   - owner: 소유자 일과, 선호, 정정, `channels`.
2. 팀을 나눈다. 팀마다 맡는 영역이 겹치지 않게 한다. 한 프로젝트나 일거리가 두 팀에 걸치면 경계를 다시 긋는다.
3. 사람을 정한다. 목표를 덮는 가장 적은 인원으로 한다. 팀마다 리더(`head`) 한 명, 담당자(`roles`)는 실제로 맡을 일이 있을 때만 둔다. 리더는 맡기고 검사만 하므로 실제 일에는 담당자가 있어야 한다.
4. preset을 고른다. preset은 그 사람이 첫 세션부터 가지고 시작할 스킬 묶음이다. `head`와 `roles` 항목마다 도켓 `presets`에서 `for`와 `skills`가 맡을 일에 가장 가까운 것 하나의 `id`를 `preset`에 적는다.
   - 리더는 보통 `head`.
   - 담당자는 일에 맞춘다. 개발은 `dev`, 서비스 운영은 `service-ops`, 서버는 `infra`, 회계는 `accounting`처럼 고른다. 이 id들이 도켓 `presets`에 실제로 있는지 만저 본다.
   - 맞는 것이 없으면 `preset`을 넣지 않는다. 그러면 리더는 `head`, 담당자는 `common`으로 시작하고 일을 받은 뒤 스스로 스킬을 더한다.
   - 목록에 없는 id는 `bad_preset`으로 거절된다.
5. 예산을 나눈다. head 예산(없으면 seed)과 역할 예산의 합이 팀 `budget` 이하여야 한다.
6. `job`은 역할마다 한 줄로 쓴다. 무엇을 맡는지 동사로.
7. 이름은 `registry.bannedNames`에 없고 기존 사람과 겹치지 않게 짓는다. id는 `^[a-z][a-z0-9-]{1,30}$` 슬러그로, `office`, `ledger`, `drafts` 같은 org 홈 예약 이름은 팀 id로 쓰지 않는다.
8. 목표는 goal-tree 스킬대로 만든다. 팀마다 최소 하나, 기간과 parent를 맞춘다.
9. 파일을 쓴다. 모양:
   `{v: 1, summary, teams: [{id, name, finalGoals, budget, head: {id, name, mission, model, thinking, budget, preset}, roles: [{..., job, preset}], goals: [...]}]}`
10. `inbox org plan propose --file plan.json`으로 낸다.
11. 거절되면 stderr에 `<코드> <위치>`가 나온다(예: `bad_preset teams[1].roles[0]`, `over_budget teams[0].budget`). 그 위치의 필드를 코드의 규칙에 맞게 고치고 다시 낸다. 위치 없이 코드만 나오면 그 코드의 규칙을 계획 전체에 대조한다.
12. `inbox org docket done <id>`. propose가 성공하면 안건은 이미 닫힌다. 이때 `docket done`이 거절돼도 다시 내지 않는다.

## 결과물
- plan.json 하나와 그 proposal id.
- summary 첫 줄: 팀 수, 인원, 총 주간 예산.

## 하지 않는 것
- 팀을 직접 만들거나 사람을 뽑지 않는다. 계획을 승인하는 건 소유자다.
- 근거 없는 팀이나 역할을 넣지 않는다.
- 소유자 시간이 필요 없는 목표에 `ownerMinutes`를 넣지 않는다.
- 거절 뒤 계획 전체를 갈아엎지 않는다.
- 조직안에 `asks` 같은 다른 키를 넣지 않는다(`bad_plan`). 불분명한 점은 고른 해석과 함께 `summary`에 한 줄로 적는다.

## 확인
- [ ] 팀 영역이 겹치지 않는다.
- [ ] 팀마다 head 예산 + 역할 예산 합이 팀 budget 이하다.
- [ ] 적은 `preset`은 모두 도켓 `presets`에 있고, 맞는 것이 없는 사람만 비웠다.
- [ ] `summary`가 600자 이하다.
- [ ] job은 한 줄이고 120자 이하다.
- [ ] 금지 이름이 없다.
- [ ] 팀마다 목표가 있고 parent 기간이 맞다.
- [ ] propose가 `ok`를 돌려줬다.
