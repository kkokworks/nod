# GitHub

`gh` CLI 로 PR 을 읽습니다.

## 설치

- Claude: `brew install gh`
- 사용자: `! gh auth login`
- 확인: `gh auth status`

## 모으기

최근 30일 안에 움직인 열린 PR 만 봅니다. 그보다 오래 멈춘 PR 은 사용자가 따로 물을 때만 봅니다. 원본 ID 는 PR 주소입니다(`--source github --key <PR 주소>`). PR 에는 마감이 없으니, 넣는 할 일마다 언제까지 끝낼지 기한을 제안합니다.

- 나를 직접 리뷰어로 지정한 PR:
  `gh search prs --state=open "user-review-requested:@me" --updated ">=$(date -v-30d +%F)" --json repository,number,title,url,updatedAt`
  팀으로만 지정된 PR 은 대개 내 리뷰가 필요 없어 이 검색에 들어오지 않습니다.
- 내가 연 PR:
  `gh search prs --state=open --author=@me --updated ">=$(date -v-30d +%F)" --json repository,number,title,url,updatedAt`
  아래 "끝남"의 리뷰 대기 확인에서 리뷰나 머지할 사람을 기다리는 것만 대기 할 일입니다. 상태 `waiting`, `--waiting-on` 은 기다리는 사람(리뷰어나 머지할 사람)입니다. 오래 멈춘 것은 재촉할지 묻습니다.

## 끝남

- PR 이 머지됐거나 닫혔으면(`gh pr view <url> --json state`) 그 PR 을 기다리던 할 일이나 리뷰 할 일은 끝난 것입니다.
- PR 리뷰를 기다리는 대기는 놓기 전과 훑을 때마다 아래를 봅니다. 기다릴 것이 없으면 대기를 그 다음 행동으로 바꾸자고 제안합니다(ledger.md 의 "명료화" 3번).
  - `gh pr view <url> --json mergeable,reviewDecision,latestReviews,reviewRequests` 와 `gh pr checks <url>` 을 봅니다.
  - `mergeable` 이 `CONFLICTING` 이거나 `gh pr checks` 에 `fail` 이 있으면 rebase·수정이 다음 행동입니다. `mergeable` 이 `UNKNOWN` 이면 GitHub 가 아직 계산 중이니 잠시 뒤 다시 봅니다.
  - `latestReviews` 에 `state` 가 `CHANGES_REQUESTED` 인 리뷰가 있고 그 리뷰어가 `reviewRequests` 에 없으면 리뷰 반영이 다음 행동입니다. 반영한 뒤 다시 리뷰를 요청해 `reviewRequests` 에 있으면 리뷰 대기입니다.
  - `reviewDecision` 은 레포 보호 규칙이 요구하는 승인을 받았는지입니다. `CHANGES_REQUESTED` 면 바로 위 줄대로 봅니다. `REVIEW_REQUIRED` 면 승인이 모자라 리뷰 대기입니다. 비었거나(보호 규칙이 승인을 요구하지 않음) `APPROVED` 면 머지가 다음 행동입니다. 다만 `gh repo view <owner/repo> --json viewerPermission` 이 `ADMIN`·`MAINTAIN`·`WRITE` 가 아니면 머지할 권한이 없으니 머지할 사람을 기다리는 대기입니다.
