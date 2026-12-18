# Slack

Slack MCP 서버의 도구로 읽습니다.

## 설치

- 필요한 것: `saved_list`·`saved_update`·`conversations_unreads`·`conversations_history`·`conversations_search_messages`·`users_search` 도구를 주는 Slack MCP 서버. 이 PC 에 로컬로 설치해 Claude Code 에 등록합니다.
- 사용자: Slack 토큰은 MCP 서버 설정에 직접 넣습니다. 대화에 붙이지 않습니다.
- config.json 의 `slack` 에 넣을 값:
  ```json
  "slack": { "selfId": "<내 사용자 ID>", "selfDm": "<나와의 DM 채널 ID>", "notifyDms": ["<알림 봇 DM 채널 ID>"] }
  ```
  - `selfId`: 나를 멘션한 메시지를 찾는 데 씁니다. 내가 보낸 아무 메시지의 `UserID` 입니다.
  - `selfDm`: 휴대폰 받아 적기용입니다. `channels_list` 의 DM 중 상대가 나인 것입니다.
  - `notifyDms`: 이슈 트래커 같은 도구가 새 댓글·멘션을 DM 으로 알려 주면, 그 봇과의 DM 채널입니다. 없으면 비웁니다.
- 확인: 이 세션의 도구 목록에 `conversations_search_messages` 가 있으면 됩니다.

## 모으기

1. 나에게 보낸 메시지: 밖에서 떠오른 일은 휴대폰 Slack 에서 나에게 보내 둡니다. `conversations_history` 로 `selfDm` 채널의 최근 14일 메시지를 읽고, 모두 후보로 둡니다. 키는 메시지 시각(`ts`)이라 `--source slack --key <ts>` 로 넣으면 다음 훑기에서 다시 들어오지 않습니다.
2. "나중에" 저장(`saved_list`): 사용자가 직접 저장한 것이라 모두 후보입니다. 키는 메시지 주소입니다. 저장에 기한이 있으면 할 일의 `--due` 로 옮기고, 없으면 기한을 제안합니다.
3. 나를 부른 메시지: 최근 7일 동안 나를 멘션한 메시지를 읽음 여부와 관계없이 찾습니다(`conversations_search_messages`, `search_query: "<@selfId>"`, `filter_date_after: <7일 전>`). 사용자는 앱에서 먼저 열어 보는 일이 많아, 안 읽은 것(`conversations_unreads`)만 보면 처리하지 않은 요청이 빠집니다. 옛 스레드에 새로 달린 답글의 멘션도 셉니다. 스레드 첫 글의 시각이나 채널 글만으로 거르지 않습니다. 멘션마다 아래 둘을 봅니다.
   - 내가 그 뒤에 답했나: 그 스레드(`conversations_replies`)에 멘션 뒤 `selfId` 의 글이 있으면 답한 것입니다.
   - 장부에 그 링크가 있나: `nod todo --all --json` 의 `links` 에 그 메시지의 링크가 있으면 장부에 있는 것입니다. 스레드 첫 글의 링크만 있으면 세지 않습니다. 옛 스레드의 새 부탁이 이미 닫힌 할 일에 묻힙니다.

   둘 다 아니면 «답 없는 멘션» 입니다. 요청이 아니어 보여도 빼지 않고, gtd:scan 의 후보 표에 «답 없는 멘션» 으로 올립니다. 제안은 요청이면 다음 행동·대기 등, 상대가 스스로 정리했거나 공유·인사처럼 답이 필요 없는 말이면 버림입니다. 버림도 장부에 넣고 버려야 다음 훑기에 다시 올라오지 않습니다. 넣을 때 키와 링크는 그 메시지의 링크입니다. 열린 대기의 스레드에 온 멘션이면 그 대기(`t<번호>`)를 함께 적습니다. 그 대기의 답일 수 있습니다. 멘션 없이 온 DM 은 안 읽은 DM(`conversations_unreads`, `channel_types: dm`)으로 봅니다.
4. 알림 DM: `notifyDms` 채널마다 `conversations_history` 로 최근 7일을 읽음 여부와 관계없이 읽습니다. 다른 사람이 내 이슈나 내가 부탁한 이슈에 단 댓글과 나를 부른 멘션이 여기 옵니다. 새 요청이면 후보로 두고, 장부의 열린 항목에 대한 답이면 "끝남"의 근거로 씁니다.
5. 넣은 뒤: "나중에" 항목을 장부에 넣었으면 Slack 에서 완료로 바꿀지 묻습니다(`saved_update`). 사용자가 원할 때만 바꿉니다.

## 끝남

- 항목이 생긴 뒤 사용자가 그 스레드에 답했으면 회신 항목은 끝난 것입니다.
- 상대가 확인·완료를 알렸으면("값이 일치합니다", "폐기했습니다") 그 일을 기다리던 항목도 끝난 것입니다.
- 항목에 스레드 링크가 없으면 제목·메모에 있는 식별자(`<레포>#40`, `ENG-12`)를 그대로 검색어로 써서 `conversations_search_messages` 로 찾습니다. 주제 낱말로 바꿔 짐작해 찾지 않습니다.
- 식별자 없이 끝나는 일도 많으니 그 일의 상대와 나눈 글도 찾습니다. `users_search` 로 상대 ID 를 찾고, `conversations_search_messages` 에 `filter_users_from: <selfId>`·`filter_users_with: <상대 ID>`·`filter_date_after: <14일 전>` 을 줍니다. 채널 스레드와 DM 이 함께 나옵니다.
- 대기의 링크가 메신저 스레드면([waiting-watch.md](../../waiting-watch.md)) 훑을 때마다 그 스레드(`conversations_replies`)를 다시 읽어, 메모의 기다리는 사람이 대기로 둔 뒤(`statusAt`) 쓴 글이 있는지 봅니다. 감시가 걸려 있으면 건너뜁니다. 있으면 답이 온 것입니다. 끝났다는 말이면 완료 후보이고, 나에게 할 일을 부탁하면 대기를 다음 행동으로 바꾸는 후보입니다.
- 대기 항목은 대기로 둔 뒤(`statusAt`) 상대가 남긴 말이 있는지 "모으기" 3·4번 결과에서도 찾습니다. 답은 링크와 다른 곳(PR 일인데 이슈 댓글, 이슈 일인데 채널 스레드)에 오는 일이 많습니다.
- 일부만 답했을 수 있으므로, 사람 없이 돌 때는 이 근거만으로 완료하지 않고 남겨 둡니다.

## 다가오는 것

- "나중에" 저장 중 기한이 그 기간 안인 것.
