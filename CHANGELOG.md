# Changelog

pi shows the entries newer than the last seen version under "Extension Updates" on the first
launch after an update. Headings must stay in the `## [x.y.z] - date` form: pi matches them
against `version` in `package.json`. Rename `[Unreleased]` to the new version when releasing.

## [Unreleased]

### Added

- CONTENT shows the scroll position in the pane title (`12 messages · 34%`).
- This changelog, so pi can show what changed after an update.
- Clicking in an input box puts the text cursor on the clicked character.

### Changed

- `e` export and `I` import check the typed path before anything runs: a path that cannot be
  written, or a file that is missing, empty or not a pi session, is refused inside the box,
  which stays open so the path can be corrected in place.
- `Y` (copy last reply) follows pi 1.6's `/copy`: a reply that was interrupted, failed or only
  called tools and left no text is skipped, and the previous answer is copied instead.
- Developed and tested against pi 1.6.0.
- `+` can be recorded as a key binding on pi 1.x.

## [0.3.0] - 2026-11-11

### Added

- Open the panel with a pi-level shortcut (`alt+l` by default, `openShortcut` in the settings).
- `X` opens a global archive manager: search, sort, project scope, `Enter` to restore one
  session, `R` to restore every visible one, `d` / `D` to delete.
- The current session shows a running spinner while the agent is working.
- Switching away from a running conversation asks for confirmation first.

### Changed

- Archived sessions leave the SESSIONS list instead of living in a second view.
- Yes / No confirmations use one dialog with the same keys everywhere.
- Footer statuses are coloured by tone: success, info or error.

### Fixed

- The command now ends when pi 1.5 disposes the panel on a session switch (mouse reporting was
  left on and the panel could not be reopened).
- The open shortcut finds the right `/lazy-panel` when two copies of the extension are loaded.
- Search hints in the footer are translated.

## [0.2.2] - 2026-10-21

### Added

- `S` picks the share destination per share: Auto (Gist first), GitHub Gist or Radius.
- Sign in to and out of Radius inside the panel when sharing.

### Fixed

- Dialog titles identify their target by name, role and time instead of truncated message text.
- Close hints are unified as `Esc/q`, and a stale footer status is cleared when a dialog opens.

## [0.2.1] - 2026-10-19

### Fixed

- Switching the language no longer drops the whole CONTENT layout cache.
- Removed dead translation keys and corrected the `Items` hint on the settings page.

## [0.2.0] - 2026-10-16

### Added

- Settings page: general options, layout width, key bindings (recorded by pressing the keys)
  and pi's theme, applied without reopening the panel.
- Key bindings that can never fire are refused when editing.
- Mouse support in list dialogs.

### Fixed

- Saving the config writes through symlinks and keeps the file's own layout.
- A stale config lock left by a crashed process is recovered safely.
- F1–F12 bindings work under the kitty keyboard protocol.

## [0.1.5] - 2026-10-02

### Added

- `x` archives sessions.
- `u` shows the context usage breakdown with prompt previews.
- `f` opens the TREE filter menu, shared with the tree dialog.
- Label timestamps in TREE.
- `?` help has a fixed-height scrolling viewport and can run the selected command.

## [0.1.4] - 2026-09-27

### Added

- `p` pins sessions to the top of the list.
- CONTENT: `zz` centers and `y` copies the selected message.
- The session info dialog shows the working directory and the source of forked sessions.
- The active session is tagged in the list, and deleting it is refused with an explanation.

## [0.1.0] - 2026-09-25

- First release: SESSIONS / TREE / CONTENT panes, `/` search, resume, tree restore with branch
  summaries, new / fork / clone, rename, delete, export / import / share, compact, mouse
  support, English and Chinese UI.
