---
name: worktree-triage
description: 쌓인 git 작업트리를 머지됨, 진행 중, 버릴 후보로 나눠 정리안을 만들 때 쓴다. 잃을 것이 없는지 먼저 확인하고, 소유자가 답하기 전에는 아무것도 지우지 않는다.
---
# 작업트리 정리 분류

작업트리마다 상태를 재고 세 갈래로 나눈 표를 만든다. 지우는 일은 소유자의 답 뒤에 한다.

## 언제

- 오더가 작업트리 정리를 맡겼을 때.
- 디스크가 모자라거나 같은 브랜치의 작업트리가 여럿 보일 때.
- 멈춘 프로젝트의 운명을 정하기 전(project-fate 스킬).

## 절차

1. 오더를 읽고 받는다: `inbox org order show <id>`, `inbox org order ack <id>`. 대상 저장소를 확인한다.
2. 저장소마다 목록을 뽑는다: `git worktree list --porcelain`. 경로, HEAD, 브랜치, `prunable` 표시를 기록한다.
3. 기본 브랜치를 최신으로 본다: `git fetch --prune origin`, 기본 브랜치 이름은 `git symbolic-ref refs/remotes/origin/HEAD`.
4. 작업트리마다 잰다.
   - 머지 여부: `git branch --merged origin/<default>`에 브랜치가 있는가. 스쿼시 머지는 여기 안 잡히니 `gh pr list --head <branch> --state all --json number,state,mergedAt`로 PR 상태도 본다.
   - 커밋 안 한 변경: `git -C <path> status --porcelain`. 무시 파일까지 보려면 `--ignored`.
   - 푸시 안 한 커밋: `git -C <path> log origin/<branch>..HEAD --oneline`. 원격 브랜치가 없으면 `git log origin/<default>..HEAD`.
   - 마지막 커밋 날짜: `git -C <path> log -1 --format=%cI`.
   - stash: `git stash list`에서 그 브랜치 것.
5. 분류한다.
   - 머지됨: PR이 머지됐거나 브랜치가 기본 브랜치에 포함됐고, 커밋 안 한 변경과 푸시 안 한 커밋이 없다.
   - 진행 중: 열린 PR이 있거나, 최근 14일 안에 커밋이 있거나, 오더가 이 브랜치를 쓴다.
   - 버릴 후보: 그 외. 닫힌 PR, 오래된 실험, 경로가 사라진 `prunable`.
6. 잃을 것을 센다. 커밋 안 한 파일, 푸시 안 한 커밋, stash가 있는 작업트리는 분류와 상관없이 "잃을 것 있음"으로 표시하고 파일 수와 커밋 수를 적는다. `.omo/` 같은 무시 폴더의 증거물도 따로 적는다.
7. 정리 절차는 workspace-cleanup 스킬의 확인 순서를 따른다. 그 스킬이 없으면 이 문서의 4, 6단계가 최소 확인이다.
8. 질문을 만든다. `asks`에 한 줄 질문(예: "머지됨 5개와 버릴 후보 3개를 지울까요?"), 권장안, 답이 없을 때 동작("아무것도 지우지 않고 다음 점검 때 다시 묻는다")을 쓴다(owner-ask 스킬).
9. 보고한다: `inbox org order report <id> --file report.json`.
10. 소유자가 승인하면 승인한 범위만 지운다: `git worktree remove <path>`(강제 옵션 없이), 그 뒤 `git worktree prune`. 브랜치 삭제는 승인에 따로 들어 있을 때만 `git branch -d`로 한다.

## 결과물

- 표: 저장소, 경로, 브랜치, 분류, PR 번호와 상태, 마지막 커밋 날짜, 커밋 안 한 파일 수, 푸시 안 한 커밋 수, 잃을 것 여부.
- 분류별 개수와 권장 처리.
- `asks`에 묶은 질문 하나.

## 하지 않는 것

- 소유자 답 전에 `git worktree remove`, `git branch -D`, 폴더 삭제를 하지 않는다.
- `--force`로 지우지 않는다. 잠긴 작업트리를 풀지 않는다.
- 커밋 안 한 변경을 임의로 커밋, stash, 버리지 않는다.
- 남의 열린 PR 브랜치를 건드리지 않는다.
- 경로를 공개 이슈나 PR에 올리지 않는다(privacy-guard 스킬).

## 확인

- [ ] `git fetch` 뒤에 머지 여부를 쟀다.
- [ ] 스쿼시 머지를 PR 상태로 다시 확인했다.
- [ ] 모든 작업트리에 커밋 안 한 변경, 푸시 안 한 커밋, stash 수가 있다.
- [ ] "잃을 것 있음" 항목이 표에 따로 보인다.
- [ ] 지운 것이 있다면 소유자 승인 범위 안이고, 지운 뒤 `git worktree list`로 다시 확인했다.
