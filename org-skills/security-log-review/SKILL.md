---
name: security-log-review
description: 리눅스 서버와 웹 서버 로그에서 인증 실패 급증, 낯선 접속 출처, 관리자 경로 탐색, 새 계정, 바뀐 cron과 systemd 유닛, 4xx/5xx 급증을 읽기 전용으로 찾아 건수와 시간 범위로 보고할 때 쓴다. 차단과 방화벽 변경은 소유자에게 넘긴다.
---
# 보안 로그 점검

서버 로그를 읽기만 해서 침입 시도와 이상 변경의 흔적을 찾는다. 결과는 건수와 시간 범위로 요약하고, 조치는 소유자에게 묻는다.

## 언제

- 주문이 서버 보안 점검이나 이상 접속 확인을 요구할 때.
- server-health-check나 incident-report 중 인증 실패나 5xx가 눈에 띌 때.
- 정기 점검 일정(예: 주 1회)이 돌아왔을 때.

## 절차

1. 접속은 소유자가 준 방법(SSH 별칭, 콘솔 등)만 쓴다. 새 키나 계정을 만들지 않는다.
2. 점검 기간을 정한다. 기본은 지난 7일, 직전 점검이 있으면 그 시각부터.
3. 인증 실패를 센다.
   - Debian/Ubuntu: `/var/log/auth.log`, RHEL 계열: `/var/log/secure`
   - `sudo journalctl -u ssh -u sshd --since "7 days ago" | grep -c "Failed password"`
   - 시간대별 분포: `sudo grep "Failed password" /var/log/auth.log | awk '{print $1,$2,substr($3,1,2)}' | sort | uniq -c`
   - 출처별 상위: `sudo grep "Failed password" /var/log/auth.log | grep -oE "from [^ ]+" | sort | uniq -c | sort -rn | head`
   - 성공한 로그인: `last -n 50`, `sudo grep "Accepted" /var/log/auth.log`
   - 급증 기준: 한 시간 건수가 평소 시간당 평균의 5배 이상.
4. 낯선 출처를 본다. 성공 로그인 출처가 소유자가 알려 준 출처 목록에 없으면 이상으로 적는다. fail2ban이 있으면 `sudo fail2ban-client status sshd`로 차단 건수만 읽는다.
5. 관리자 경로 탐색을 센다.
   - nginx: `/var/log/nginx/access.log`, `error.log`
   - Apache: `/var/log/apache2/access.log`(Debian) 또는 `/var/log/httpd/access_log`(RHEL)
   - `grep -Ec "wp-login|wp-admin|phpmyadmin|/\.env|/\.git|/admin|xmlrpc" /var/log/nginx/access.log`
   - 회전된 로그는 `zgrep`으로 같이 본다.
6. 4xx/5xx 급증을 본다.
   - 상태 코드별: `awk '{print $9}' /var/log/nginx/access.log | sort | uniq -c | sort -rn`
   - 분 단위 5xx: `awk '$9 ~ /^5/ {print substr($4,2,17)}' /var/log/nginx/access.log | uniq -c | sort -rn | head`
   - 로그 형식이 다르면 상태 코드 열 위치를 먼저 확인한다.
7. 새 계정과 권한 변경을 본다.
   - `sudo grep -E "useradd|usermod|groupadd|passwd" /var/log/auth.log`
   - `awk -F: '$3>=1000 {print $1}' /etc/passwd`를 지난 점검 목록과 비교한다.
   - `getent group sudo wheel`
   - `ls -la ~/.ssh/authorized_keys`와 각 사용자의 수정 시각.
8. 바뀐 예약 작업과 서비스를 본다.
   - `sudo ls -la --time-style=long-iso /etc/cron.* /var/spool/cron/crontabs 2>/dev/null`
   - `sudo crontab -l`, 사용자별 `sudo crontab -l -u <user>`
   - `sudo find /etc/systemd/system /lib/systemd/system -newermt "7 days ago" -type f`
   - `systemctl list-timers --all`
9. 빈 결과를 그대로 믿지 않는다. 권한 부족, 로그 회전, journald만 쓰는 배포판인지 확인한다(evidence-first).
10. 이상 항목마다 건수, 시간 범위, 판단 근거가 된 명령을 적는다. 조치가 필요하면 asks에 질문으로 넣는다(owner-ask).

## 결과물

- 보고(owner-report 형식)의 evidence에 항목별 표: 항목, 건수, 시간 범위, 평소 대비, 판단(정상/주의/이상), 확인 명령.
- 주소는 공개되는 곳(이슈, PR, 공개 저장소)에 쓰지 않는다. "출처 12곳, 상위 1곳이 전체의 60%"처럼 적는다.
- 차단, 방화벽, 계정 잠금이 필요해 보이면 asks에 한 줄 질문, 권장안, 답이 없을 때의 동작.

## 하지 않는 것

- IP 차단, 방화벽 규칙, fail2ban 설정, 보안 그룹 변경. 모두 소유자 결정이다.
- 계정 삭제나 잠금, 키 제거, cron이나 서비스 중지.
- 로그 삭제나 회전 강제.
- 원본 주소, 사용자 이름, 요청 본문을 공개된 곳에 붙이기(privacy-guard).
- 소유자가 주지 않은 경로로 서버에 접속하기.

## 확인

- [ ] 모든 명령이 읽기 전용이었다.
- [ ] 점검 기간과 회전된 로그까지 포함했는지 적었다.
- [ ] 빈 결과마다 권한과 로그 위치를 다시 확인했다.
- [ ] 이상 항목마다 건수, 시간 범위, 명령이 있다.
- [ ] 보고에 원본 주소나 계정 이름이 없다.
- [ ] 조치는 asks의 질문으로만 남겼다.
