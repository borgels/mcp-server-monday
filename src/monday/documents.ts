/**
 * Every GraphQL document this server sends to the monday.com platform API
 * (https://developer.monday.com/api-reference). The client sends nothing
 * else: a read names one of READ_QUERIES and a write one of MUTATIONS. A read
 * document never holds a mutation, and the client checks that before it
 * sends one.
 *
 * The documents ask only for the fields a tool gives on. Nothing here changes
 * users, teams, permissions, account settings or webhooks, and nothing
 * deletes a board, a group or a workspace.
 */

/** The fields of a column value every tool returns, with the typed fields whose `text` is empty. */
const COLUMN_VALUE = `id type text value column { title }
      ... on StatusValue { index label is_done }
      ... on PeopleValue { persons_and_teams { id kind } }
      ... on DateValue { date time }
      ... on TimelineValue { from to }
      ... on MirrorValue { display_value }
      ... on BoardRelationValue { display_value linked_item_ids }
      ... on DependencyValue { display_value linked_item_ids }
      ... on FormulaValue { display_value }`;

/** The fields of an item in a list. */
const ITEM = `id name state created_at updated_at url
    group { id title }
    board { id name }
    column_values { ${COLUMN_VALUE} }`;

const PAGE = 'cursor items';

/** The fields of a user that say whether the person may work through the token (items.ts, personFromUsers). */
const USER_CHECK = 'id email status is_guest is_view_only';


/** What says whether a person may reach a board with the shared key (board-guard.ts). */
const BOARD_ACCESS = `id board_kind workspace { id kind } subscribers { id } team_subscribers { id users { id } }`;

/**
 * What a change to one item needs: its board's id and columns, and its people values. With who may reach the board,
 * so the board guard needs no request of its own for a change made for a person.
 */
const ITEM_CONTEXT = `id board { ${BOARD_ACCESS} columns { id title type settings } }
    column_values { id ... on PeopleValue { persons_and_teams { id kind } } }`;

export const READ_QUERIES = Object.freeze({
  // The boards' kind and who is on them, and the person, for the board guard (board-guard.ts).
  guardBoards: `query GuardBoards($ids: [ID!], $emails: [String!]) {
  boards(ids: $ids, limit: 100) { ${BOARD_ACCESS} }
  users(emails: $emails, limit: 5) { ${USER_CHECK} }
}`,
  // The board of each item, the same way.
  guardItems: `query GuardItems($ids: [ID!], $emails: [String!]) {
  items(ids: $ids, limit: 100) { id board { ${BOARD_ACCESS} } }
  users(emails: $emails, limit: 5) { ${USER_CHECK} }
}`,
  me: `query Me {
  me { id name email account { id name slug } }
}`,
  userByEmail: `query UserByEmail($emails: [String!]) {
  users(emails: $emails, limit: 5) { ${USER_CHECK} }
}`,
  updateAuthor: `query UpdateAuthor($ids: [ID!]) {
  updates(ids: $ids, limit: 1) { id creator_id item_id }
}`,
  workspaces: `query Workspaces($limit: Int!, $page: Int!) {
  workspaces(limit: $limit, page: $page, state: active) { id name kind description }
}`,
  boards: `query Boards($limit: Int!, $page: Int!, $workspaceIds: [ID], $state: State) {
  boards(limit: $limit, page: $page, workspace_ids: $workspaceIds, state: $state, order_by: used_at) {
    id name description state type board_kind workspace_id items_count updated_at url
  }
}`,
  board: `query Board($ids: [ID!]) {
  boards(ids: $ids) {
    id name description state type board_kind workspace_id items_count updated_at url
    owners { id name }
    columns { id title type settings }
    groups { id title color position archived }
  }
}`,
  boardColumns: `query BoardColumns($ids: [ID!]) {
  boards(ids: $ids) { id columns { id title type settings } }
}`,
  itemsPage: `query ItemsPage($ids: [ID!], $limit: Int!, $queryParams: ItemsQuery) {
  boards(ids: $ids) {
    items_page(limit: $limit, query_params: $queryParams) {
      ${PAGE} { ${ITEM} }
    }
  }
}`,
  // Items with the item they are a subitem of (null on a board's own items): for my_items across a board and its subitems.
  myItemsPage: `query MyItemsPage($ids: [ID!], $limit: Int!, $queryParams: ItemsQuery) {
  boards(ids: $ids) {
    items_page(limit: $limit, query_params: $queryParams) {
      ${PAGE} { ${ITEM} parent_item { id name } }
    }
  }
}`,
  // Items with their time tracking sessions (who started each, when it started and ended), for time_report.
  timeItemsPage: `query TimeItemsPage($ids: [ID!], $limit: Int!) {
  boards(ids: $ids) {
    items_page(limit: $limit) {
      cursor items {
        id name state url
        column_values(types: [time_tracking]) {
          id column { title }
          ... on TimeTrackingValue { duration running started_at history { started_user_id started_at ended_at } }
        }
      }
    }
  }
}`,
  usersByIds: `query UsersByIds($ids: [ID!], $limit: Int!) {
  users(ids: $ids, limit: $limit) { id name }
}`,
  nextItemsPage: `query NextItemsPage($cursor: String!, $limit: Int!) {
  next_items_page(cursor: $cursor, limit: $limit) {
    ${PAGE} { ${ITEM} }
  }
}`,
  item: `query Item($ids: [ID!], $updates: Int!) {
  items(ids: $ids) {
    ${ITEM}
    parent_item { id name }
    subitems { id name state column_values { ${COLUMN_VALUE} } }
    updates(limit: $updates) { id text_body created_at creator { id name } }
  }
}`,
  // An item's board with its columns, and the item's people values, in one request (a change needs all three).
  itemContext: `query ItemContext($ids: [ID!]) {
  items(ids: $ids) { ${ITEM_CONTEXT} }
}`,
  // The same, and the person's user by email, for a change made for a person from the host.
  itemContextAs: `query ItemContextAs($ids: [ID!], $emails: [String!]) {
  items(ids: $ids) { ${ITEM_CONTEXT} }
  users(emails: $emails, limit: 5) { ${USER_CHECK} }
}`,
  updates: `query Updates($ids: [ID!], $limit: Int!, $page: Int!) {
  items(ids: $ids) {
    id name
    updates(limit: $limit, page: $page) {
      id text_body created_at updated_at creator { id name }
      replies { id text_body created_at creator { id name } }
    }
  }
}`,
  users: `query Users($limit: Int!, $page: Int!, $name: String, $emails: [String!]) {
  users(limit: $limit, page: $page, name: $name, emails: $emails) {
    id name email title status teams { id name }
  }
}`,
  teams: `query Teams {
  teams { id name users { id name } }
}`,
  activity: `query Activity($ids: [ID!], $limit: Int!, $page: Int!, $from: ISO8601DateTime, $to: ISO8601DateTime) {
  boards(ids: $ids) {
    id name
    activity_logs(limit: $limit, page: $page, from: $from, to: $to) { id event entity created_at user_id data }
  }
}`,
});

export type ReadQueryName = keyof typeof READ_QUERIES;

export const MUTATIONS = Object.freeze({
  createItem: `mutation CreateItem($boardId: ID!, $groupId: String, $name: String!, $values: JSON, $labels: Boolean) {
  create_item(board_id: $boardId, group_id: $groupId, item_name: $name, column_values: $values, create_labels_if_missing: $labels) {
    id name url group { id title } board { id }
  }
}`,
  createSubitem: `mutation CreateSubitem($parentId: ID!, $name: String!, $values: JSON, $labels: Boolean) {
  create_subitem(parent_item_id: $parentId, item_name: $name, column_values: $values, create_labels_if_missing: $labels) {
    id name url board { id }
  }
}`,
  changeValues: `mutation ChangeValues($boardId: ID!, $itemId: ID!, $values: JSON!, $labels: Boolean) {
  change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $values, create_labels_if_missing: $labels) {
    id name
  }
}`,
  moveToGroup: `mutation MoveToGroup($itemId: ID!, $groupId: String!) {
  move_item_to_group(item_id: $itemId, group_id: $groupId) { id group { id title } }
}`,
  archiveItem: `mutation ArchiveItem($itemId: ID!) {
  archive_item(item_id: $itemId) { id state }
}`,
  deleteItem: `mutation DeleteItem($itemId: ID!) {
  delete_item(item_id: $itemId) { id }
}`,
  duplicateItem: `mutation DuplicateItem($boardId: ID!, $itemId: ID!, $withUpdates: Boolean) {
  duplicate_item(board_id: $boardId, item_id: $itemId, with_updates: $withUpdates) { id name }
}`,
  createUpdate: `mutation CreateUpdate($itemId: ID!, $body: String!, $parentId: ID) {
  create_update(item_id: $itemId, body: $body, parent_id: $parentId) { id created_at }
}`,
  editUpdate: `mutation EditUpdate($id: ID!, $body: String!) {
  edit_update(id: $id, body: $body) { id }
}`,
  deleteUpdate: `mutation DeleteUpdate($id: ID!) {
  delete_update(id: $id) { id }
}`,
  createGroup: `mutation CreateGroup($boardId: ID!, $name: String!) {
  create_group(board_id: $boardId, group_name: $name) { id title }
}`,
  createBoard: `mutation CreateBoard($name: String!, $kind: BoardKind!, $workspaceId: ID, $templateId: ID, $description: String) {
  create_board(board_name: $name, board_kind: $kind, workspace_id: $workspaceId, template_id: $templateId, description: $description) {
    id name url
  }
}`,
  createColumn: `mutation CreateColumn($boardId: ID!, $title: String!, $type: ColumnType!, $description: String) {
  create_column(board_id: $boardId, title: $title, column_type: $type, description: $description) { id title type }
}`,
  notify: `mutation Notify($userId: ID!, $targetId: ID!, $text: String!, $targetType: NotificationTargetType!) {
  create_notification(user_id: $userId, target_id: $targetId, text: $text, target_type: $targetType) { text }
}`,
});

export type MutationName = keyof typeof MUTATIONS;
