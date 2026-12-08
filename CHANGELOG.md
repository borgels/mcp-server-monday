# Changelog

## Unreleased

- The package is not on npm: README and server.json no longer offer `npx`; install from the tarball on the GitHub
  release. `release.yml` attaches the tarball to a release for the tag and skips npm and the MCP Registry until the
  repository variable `NPM_PUBLISH` is `true`.

## 0.1.0

- First release: an MCP server and an embeddable gateway (`./gateway`) for
  the monday.com GraphQL API (version `2026-10`), built from the shared
  server template.
- Reads: a search of the tools themselves, connection check, workspaces, boards, a board with its groups,
  columns and status labels, items with filters (group, name, people, status
  labels, date range) and cursor pages, one item with subitems and updates,
  my items, a board summary (per group, status and person, done and past
  its date), updates, users, teams and the board activity log.
- Changes (off unless writes are enabled): create, change, duplicate,
  archive and delete items; set a status; assign people (add, remove,
  replace); move to a group; subitems; write, edit and delete updates;
  create groups, boards and columns; notify a user; and batch tools to
  create or change up to 100 items in one call.
- Column values from plain values (a status label, a date, user ids or
  "me", numbers, text and more), checked against the board's columns before
  anything is sent.
- Act as a person: a change is made only when the person has one active
  monday.com user with the verified email.
- Errors in our own words, by HTTP status or by a monday.com error code from
  a fixed list; reads are retried on rate limits within a budget, changes
  never.
