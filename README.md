**English** | [中文](./README.zh.md)

# pi-lazy-panel

## Introduction

pi-lazy-panel is a panel for managing [pi](https://pi.dev) sessions and session trees, offering a lazygit-style workflow and TUI look. Once installed, run `/lazy-panel` — or press the `alt+l` shortcut it registers in pi — to open a full-terminal three-pane interface:

- Top-left **SESSIONS**: the history of past sessions (mirrors `/resume`)
- Bottom-left **TREE**: the conversation tree of the selected session (mirrors `/tree`, switches automatically with the selection above)
- Right **CONTENT**: the conversation detail of the selected node, rendered with pi's native Markdown, distinguishing "me" from "AI"

Everyday session operations (new / resume / fork / clone / rename / delete / compact / export / import / share / copy / pin / archive / context usage) are all condensed into single-key shortcuts — no mouse required.

Press `,` (or run `/lazy-panel settings`) for the built-in **settings page**: General (language, default scope, default sort), Layout (how wide the left column is), Keybindings (per scope, recorded by pressing the keys you want; the pi-level open shortcut sits at the top of this page) and Theme (switches pi's own theme). Every edit takes effect at once and is written back to `~/.pi/agent/lazy-panel.json` — no hand-editing JSON.

## Preview

![pi-lazy-panel preview](https://raw.githubusercontent.com/JessieChan0730/pi-lazy-panel/HEAD/assets/readme/preview-en.png)

## Features

1. **Pure keyboard flow** — most operations take a single key (`h`/`j`/`k`/`l` and arrow keys to navigate, `d` to delete, `r` to rename, à la lazygit); `?` lists commands for the current pane and lets you run the selected one directly with `Enter`
2. **Three linked panes** — SESSIONS → TREE → CONTENT cascade-refresh as the cursor moves
3. **Full session command coverage** — resume / new / fork / clone / rename / delete (including batch delete and force-deleting an idle current session) / compact / export / import / share / copy
4. **Organization & safety** — pin sessions to the top (`p`), multi-select (`Space`), non-destructive archiving with a cross-directory archive manager (`x` / `X`), live cross-terminal running indicators, and confirmation before switching away from an active conversation
5. **Session-tree navigation** — collapsible outline (`z`), five filter modes (`f`), full-tree dialog (`a`), node labels and timestamps (`L` / `T`), and restore to any node choosing "No summary / Summarize / Summarize with custom prompt"
6. **Context usage & changelogs** — inspect context-window usage by category and preview/copy prompts (`u`), plus a tabbed changelog viewer for both `pi` and `pi-lazy-panel` (`@`)
7. **lazygit-style search** — `/` jumps in place, `n` / `N` cycle matches, with `name:` `model:` `path:` `tag:` `role:` `after:` `before:` qualifiers
8. **Built-in settings page (`,` or `/lazy-panel settings`)** — edit General / Layout / Keybindings / Theme in place; keybindings are recorded by pressing keys with collision checks, Theme switches pi's built-in and `~/.pi/agent/themes/` custom themes, and each edit is saved immediately
9. **Bilingual, customizable & ready out of the box** — English and Chinese (follows system language), full keybinding overrides in `~/.pi/agent/lazy-panel.json`, light mouse support (wheel, click, double-click), and a pi-level global shortcut (`alt+l` by default, configurable via `openShortcut`)

## Quick start

Requires [pi](https://pi.dev) to be installed. Run the install command inside pi:

```bash
# npm
pi install npm:pi-lazy-panel

# GitHub
pi install git:github.com/JessieChan0730/pi-lazy-panel
```

After installing, run `/lazy-panel` (or press `alt+l`) inside pi to open the panel; `?` shows all shortcuts for the current pane, and `,` (or `/lazy-panel settings`) opens the settings page.

To uninstall:

```bash
# npm
pi remove npm:pi-lazy-panel

# GitHub
pi remove git:github.com/JessieChan0730/pi-lazy-panel
```

After an update, pi shows what changed on its next launch for npm installs. Git installs do not include the changelog; see [GitHub Releases](https://github.com/JessieChan0730/pi-lazy-panel/releases) instead.

## Local development

The pi-related packages are `devDependencies`, so you must install dependencies after cloning:

```bash
npm install            # install dependencies (pi packages included; not installed automatically by default)
npm run dev            # load the plugin temporarily via pi -e ./index.ts, without writing config
npm run install:pi     # pi install . registers this directory into pi (once only); after editing code, run /reload in pi to pick up the latest
npm run uninstall:pi   # pi remove . unregisters this directory from pi
```

If an npm installation is also present, disable its extension with `pi config` while testing the local copy, or remove it with `pi remove npm:pi-lazy-panel`. Reload or restart pi afterward. If multiple copies are enabled, the open shortcut resolves its own entry's actual command name (`/lazy-panel` or `/lazy-panel:N`) at keypress time. Pi still gives a shared shortcut to the last-loaded extension; unresolved or ambiguous matches show a warning instead of sending an invalid command.

Run the full check suite before committing (same as the pre-push hook):

```bash
npm run lint           # ESLint
npm run check          # tsc --noEmit
npm test               # unit tests
npm run i18n:check     # English/Chinese copy alignment
```

## Compatibility

- **Runtime**: Node.js ≥ 20.
- **pi version**: runs as a pi plugin, depending on pi's session API (`@earendil-works/pi-coding-agent`).
- **Run mode**: available only in pi's TUI mode (`/lazy-panel` refuses to open outside TUI mode).
- **OS**: cross-platform — Windows / macOS / Linux all work (paths are handled uniformly per platform).
- **Terminal**: mouse support in regular mode needs a terminal that supports SGR mouse reporting (virtually all modern terminals do); without it, keyboard operation is unaffected.
- **Optional external commands**: `/share` opens a destination menu — Auto (private GitHub Gist when `gh` is logged in, otherwise Radius), GitHub Gist, or Radius. Radius uses pi's `/login radius` credential, while the gist path needs a logged-in GitHub CLI (`gh`); choosing Radius without a credential runs the same sign-in inside the panel (account / API key, browser or device code) and then continues the share. When deleting a session, `trash` is used if available (moving it to the recycle bin), otherwise the file is deleted directly.

## Configuration

The config file lives at `~/.pi/agent/lazy-panel.json`. Every field is optional and falls back to a built-in default when omitted:

```json
{
 "locale": "zh",
 "openShortcut": "alt+l",
 "defaultScope": "all",
 "defaultSort": "recent",
 "leftColumnRatio": 0.25,
 "keymap": {
  "global": { "help": "F1", "scope-all": ["A", "ctrl+space"] },
  "sessions": { "session-delete": "ctrl+d", "session-share": null }
 }
}
```

| Field             | Description                     | Values / range                                      | Default                |
| ----------------- | ------------------------------- | --------------------------------------------------- | ---------------------- |
| `locale`          | UI language                     | `"en"` / `"zh"`                                     | follows system language |
| `openShortcut`    | pi-level key that opens the panel | one key with a modifier, or `F1`–`F12`; `null` disables | `"alt+l"`          |
| `defaultScope`    | session scope on open           | `"current-folder"` / `"all"`                        | `"current-folder"`     |
| `defaultSort`     | session list ordering           | `"recent"` / `"created"` / `"title"` / `"threaded"` | `"recent"`             |
| `leftColumnRatio` | left column width ratio         | `0.15` ~ `0.6`                                      | `0.25`                 |
| `keymap`          | custom keybindings              | see below                                           | built-in keys          |

`keymap` is grouped by `scope` (`global` / `sessions` / `tree` / `content` / `tree-dialog`); the key is an action id and the value is one or more chords (e.g. `"ctrl+d"`, `["A", "ctrl+space"]`). A user-provided binding **replaces the action's default entirely**, and `null` unbinds it. See [docs/keybindings.md](./docs/keybindings.md) for the full list of action ids and keybindings.

`openShortcut` is read once when the extension loads — run pi's `/reload` after changing it. Set it to `null` to keep only `/lazy-panel`. The settings page edits it too (**Keybindings → Open shortcut (pi)**: press a new key, turn it off, or fall back to the default).

The settings page (`,`) edits this same file: it patches only the fields you changed, leaves the rest of the file — including its indentation and line endings — as it was, and merges unrelated changes made in another window (a conflict on the same field stops the write and offers a retry).

## Roadmap & known issues

Ongoing work focuses on keeping up with new pi releases, polish, and bug fixes.

Two display quirks are known and still open: closing `?` and switching panes right away can leave a one-frame ghost, and in pi's regular (main-screen) TUI mode a long session can clip the panel's top rows — `pi --tui-mode fullscreen` (or `"tuiMode": "fullscreen"` in pi's `settings.json`) avoids the latter.

## Contributing

Contributions are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md) for the local setup, coding conventions and commit/PR flow.

## License

Licensed under the [MIT License](./LICENSE).
