---
name: cloud-cost-check
description: Oracle Cloud(OCI), 네이버 클라우드(NCloud) 같은 클라우드의 청구 화면이나 소유자가 설정한 CLI로 서비스별 비용, 전월 대비 변화, 쉬는 자원, 무료 한도를 읽어 보고할 때 쓴다. 삭제나 축소는 소유자에게 묻는다.
---
# 클라우드 비용 점검

클라우드 청구 내역을 읽고 새는 돈과 줄일 후보를 찾는다. 자원은 건드리지 않고 목록과 질문만 낸다.

## 언제

- 월초에 지난달 청구가 확정됐을 때.
- 주문이 비용 확인이나 절감 후보를 요구할 때.
- 예산 경고나 예상보다 큰 청구 알림이 왔을 때.

## 절차

1. 접근 방법을 정한다. 소유자가 로그인해 둔 브라우저(aside-browser 또는 ego-browser 스킬)나 소유자가 설정해 둔 CLI만 쓴다. 자격 증명을 새로 만들거나 입력하지 않는다.
2. 청구 화면을 연다.
   - OCI: 콘솔 메뉴 > Billing & Cost Management > Cost Analysis. 기간을 이번 달과 지난달로, Group by를 Service로 둔다.
   - NCloud: 콘솔 Menu > All Services > Management & Governance > Cost Explorer > Cost Analysis. 기간과 계정을 고르고 서비스별로 본다.
   - 다른 클라우드도 같은 순서로 "서비스별, 월별" 화면을 찾는다.
3. 서비스별 비용 표를 만든다. 열: 서비스, 이번 달, 지난달, 차이, 증감률.
   - 증감률 20% 이상이거나 차이가 월 총액의 10% 이상이면 원인을 찾는다(새 자원, 트래픽, 단가 변경).
4. 쉬는 자원을 찾는다. CLI가 있으면 읽기 명령만 쓴다.
   - 정지된 인스턴스에 붙은 디스크: OCI `oci compute instance list --compartment-id <id> --lifecycle-state STOPPED`, 이어서 `oci compute boot-volume-attachment list`
   - 붙지 않은 블록 볼륨: `oci bv volume list --compartment-id <id>`와 attachment 목록 비교.
   - 오래된 스냅숏과 백업: `oci bv boot-volume-backup list`, `oci bv backup list`의 생성일. 90일 넘은 것을 후보로.
   - 붙지 않은 공인 주소: `oci network public-ip list --scope REGION --lifetime RESERVED`에서 할당 대상이 없는 것.
   - NCloud는 콘솔의 Server, Storage, Public IP 화면에서 같은 항목(정지 서버, 미연결 스토리지, 미할당 공인 IP, 오래된 스냅숏)을 본다.
5. 무료 한도를 확인한다. OCI Always Free 자원이나 NCloud 무료 제공량이 있으면 사용량과 한도를 같이 적고, 80% 넘으면 주의로 표시한다. 한도 수치는 그날 공식 문서에서 다시 확인한다.
6. 후보마다 월 예상 절감액을 계산한다. 단가를 모르면 "추정"이라고 적는다.
7. 삭제나 축소 후보는 asks에 묶어서 묻는다(decision-bundle). 각 항목에 되돌릴 수 있는지 적는다(스냅숏 삭제는 되돌릴 수 없다).
8. 다음 점검을 `inbox org order progress <id> --text "<요약>" --next-check <다음 달 3일 ISO 시각>`으로 잡는다.

## 결과물

- 서비스별 비용 표와 전월 대비 변화.
- 쉬는 자원 표: 종류, 이름이나 OCID 앞부분, 상태, 생성일, 월 비용, 되돌릴 수 있는지.
- 무료 한도 표: 자원, 사용량, 한도, 비율.
- asks: 정리 후보별 한 줄 질문, 권장안, 답이 없을 때의 동작(아무것도 지우지 않음).

## 하지 않는 것

- 자원 삭제, 정지, 크기 축소, 요금제 변경, 예약 구매. 모두 소유자 결정이다.
- 결제 수단, 예산 알림, 계정 설정 바꾸기.
- 청구서 원본, 계정 번호, 카드 정보를 보고나 공개된 곳에 옮기기(privacy-guard).
- 콘솔에서 쓰기 버튼 누르기. 읽기 화면만 연다.

## 확인

- [ ] 이번 달과 지난달 숫자를 같은 화면, 같은 기준으로 읽었다.
- [ ] 큰 증감마다 원인이나 "원인 미확인"이 적혀 있다.
- [ ] 쉬는 자원 후보마다 근거 화면이나 명령이 있다.
- [ ] 추정한 금액은 추정이라고 표시했다.
- [ ] 아무 자원도 바꾸지 않았다.
- [ ] 다음 점검 시각을 잡았다.

## 출처

- OCI Billing and Cost Management: https://docs.oracle.com/en-us/iaas/Content/Billing/home.htm
- OCI Cost Analysis: https://docs.oracle.com/en-us/iaas/Content/Billing/Concepts/costanalysisoverview.htm
- NCloud Cost Explorer 상품: https://www.ncloud.com/product/management/costExplorer
- NCloud 비용 분석 메뉴 경로 가이드: https://www.fin-ncloud.com/guideCenter/guide/37
