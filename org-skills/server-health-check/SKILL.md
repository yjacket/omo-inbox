---
name: server-health-check
description: OCI, NCloud 같은 리눅스 클라우드 서버의 상태를 읽기 전용으로 점검할 때 쓴다. 디스크, 메모리, CPU, 프로세스, 서비스, 오류 로그, 인증서 만료, 보안 업데이트를 보고 기준을 넘은 것을 표로 보고한다.
---
# 서버 상태 점검

리눅스 서버를 바꾸지 않고 상태만 읽는다. 이상은 근거와 함께 표로 보고하고, 고치는 일은 소유자가 정한다.

## 언제

- 주문이 서버 점검을 요청할 때.
- 서비스가 느리거나 멈췄다는 스레드가 올 때.
- 정기 점검 시각이 되어 세션이 깨어났을 때.

## 절차

1. 접속은 소유자가 준 방법만 쓴다(정해진 SSH 별칭, 클라우드 콘솔, 배스천). 다른 키나 계정을 찾거나 만들지 않는다. 접속 정보는 보고에 적지 않는다.
2. 기본 정보: `hostnamectl`, `uptime`, `cat /etc/os-release`.
3. 디스크: `df -hT -x tmpfs -x devtmpfs`, `df -i`, 큰 곳 찾기 `sudo du -xh --max-depth=1 /var | sort -h | tail`.
4. 메모리: `free -m`, OOM 흔적 `journalctl -k --since "7 days ago" | grep -i "out of memory"`.
5. CPU와 부하: `nproc`, `uptime`의 load average, `top -b -n1 | head -20`.
6. 프로세스: `ps aux --sort=-%mem | head -10`, `ps aux --sort=-%cpu | head -10`.
7. 서비스: `systemctl --failed`, 주요 서비스 `systemctl status <unit> --no-pager`, 재시작 횟수 `systemctl show <unit> -p NRestarts`.
8. 열린 포트: `sudo ss -tulpn`. 프로젝트 문서에 없는 리슨 포트를 표시한다.
9. 오류 로그: `journalctl -p err --since "24 hours ago" --no-pager | tail -50`, 웹 서버 오류 로그 끝 50줄.
10. 인증서 만료: `echo | openssl s_client -connect <도메인>:443 -servername <도메인> 2>/dev/null | openssl x509 -noout -enddate`. 로컬 파일이면 `openssl x509 -noout -enddate -in <cert.pem>`.
11. 보안 업데이트(목록만):
    - Debian/Ubuntu: `apt list --upgradable 2>/dev/null`, 재부팅 필요 `ls /var/run/reboot-required`.
    - RHEL/Oracle Linux/Rocky: `dnf check-update --security` 또는 `dnf updateinfo list security`.
12. 시간 동기화: `timedatectl`의 `System clock synchronized`.
13. 기준과 비교해 표를 만든다.
14. 주문에 다음 점검이 남아 있으면 `inbox org order progress <id> --text ... --next-check <ISO 시각>`을 남기고 끝낸다. 주문을 끝낼 때만 `inbox org order report <id> --file report.json`을 낸다. 보고 뒤에는 진행 메모를 남길 수 없다.

### 기준

| 항목 | 주의 | 위험 |
|---|---|---|
| 디스크 사용률, inode | 80% 이상 | 90% 이상 |
| 사용 가능 메모리 | 15% 미만 | 5% 미만 또는 OOM 기록 |
| 스왑 사용 | 50% 이상 | 80% 이상 |
| 15분 load average | 코어 수 이상 | 코어 수 2배 이상 |
| 실패한 systemd 유닛 | | 1개 이상 |
| 서비스 재시작(NRestarts) | 하루 1회 이상 | 하루 5회 이상 |
| 오류 로그 | 24시간 10건 이상 | 같은 오류 반복 100건 이상 |
| 인증서 만료 | 30일 이내 | 7일 이내 |
| 보안 업데이트 | 대기 있음 | 14일 넘게 대기, 재부팅 필요 표시 |
| 시간 동기화 | | 꺼짐 |

## 결과물

- `summary` 첫 줄: 위험 개수와 가장 급한 한 건.
- 표: 항목, 값, 판정(정상, 주의, 위험), 근거 명령.
- `evidence`: 명령과 출력 끝부분. 공인 주소, 호스트 내부 이름, 계정 이름은 지운다.
- `asks`: 고칠 일마다 owner-ask 형식(예: "디스크 92%, 오래된 로그를 지울까요?").
- 인증서나 도메인 만료는 expiry-watch로 일정에 올린다.

## 하지 않는 것

- 패키지 설치, 업데이트, 재부팅, 서비스 재시작, 파일 삭제, 방화벽이나 설정 변경을 하지 않는다. 모두 소유자가 정한다.
- `apt upgrade`, `dnf update`, `systemctl restart`처럼 상태를 바꾸는 명령을 쓰지 않는다.
- 키, 비밀번호, 접속 주소를 보고나 로그에 남기지 않는다.
- 소유자가 주지 않은 접속 경로를 시도하지 않는다.

## 확인

- [ ] 표의 모든 항목에 실제 명령 출력 근거가 있는가.
- [ ] 빈 출력은 권한이나 명령 없음이 아닌지 종료 코드로 확인했는가.
- [ ] 상태를 바꾸는 명령을 하나도 실행하지 않았는가.
- [ ] 보고에 주소, 호스트 이름, 비밀이 없는가.
- [ ] 점검이 남았으면 다음 점검 시각을 걸었고, 끝났으면 보고했는가.
