**English** | [中文](./keybindings.zh.md)

# Keybindings & configuration

The single source of truth for the default keys is `src/config/keymap.ts`. You can override any binding under `keymap.<scope>.<action-id>` in `~/.pi/agent/lazy-panel.json` (scopes: `global`, `sessions`, `tree`, `content`, `tree-dialog`). An action id is exactly a member of the `ActionId` union in `src/types.ts`.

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
    "global":   { "help": "F1", "scope-all": ["A", "ctrl+space"] },
    "sessions": { "session-delete": "ctrl+d", "session-share": null }
  }
}
```

| Field | Description | Values / range | Default |
| --- | --- | --- | --- |
| `locale` | UI language | `"en"` / `"zh"` | follows system language |
| `openShortcut` | pi-level key that opens the panel (see below) | one key with a modifier, or `F1`–`F12`; `null` disables | `"alt+l"` |
| `defaultScope` | session scope on open | `"current-folder"` / `"all"` | `"current-folder"` |
| `defaultSort` | session list ordering | `"recent"` / `"created"` / `"title"` / `"threaded"` | `"recent"` |
| `leftColumnRatio` | left column width ratio | `0.15` ~ `0.6` | `0.25` |
| `keymap` | custom keybindings (see below) | grouped by scope | built-in keys |

- Invalid `locale` / `defaultScope` / `defaultSort` fall back to the default, an out-of-range `leftColumnRatio` is ignored too, and the panel reports it in the footer when it opens.
- When `locale` is omitted it is auto-detected from the system language (see `src/i18n/index.ts`).

## Opening the panel

Installing the plugin also registers a pi-level shortcut, **`alt+l`**, so the panel opens straight from pi's editor without typing `/lazy-panel`. It runs the very same command, so everything the command can do (resume, fork, import, …) works from the shortcut too; pi lists it under **Extensions** in its own keyboard-shortcut help.

- It is read from `openShortcut` **once, when the extension loads**: after editing the key, run pi's `/reload` (or restart pi) to apply it. `null` disables the shortcut.
- The key has to be a single key with a modifier (`ctrl` / `shift` / `alt` / `super`) or an F-key. A bare letter, Enter or Tab is rejected (with a warning in the panel footer), because it would swallow ordinary typing in pi's editor.
- It only fires in pi's editor — inside the panel the normal keymap applies.
- The settings page edits it too: **Keybindings → Open shortcut (pi)** presses-to-record a new key, turns it off, or falls back to the default. That page shows the saved value right away, but pi only re-registers it after `/reload`.

## Plugin settings

Press **`,`** in any main pane, select **Open plugin settings** from `?`, or run **`/lazy-panel settings`**. The command works even when `settings-open` is unbound. Existing dialogs and search inputs keep their keys; settings cannot be opened inside the full tree dialog.

**General** edits the language and configured default scope/sort (not temporary browsing choices). Enter opens a choice menu, and the selection is written and takes effect at once — there is no save step. Language changes apply immediately; default scope/sort apply the next time the panel opens, without moving or reordering the current session list. Follow system removes the language override.

**Keybindings** are editable: the top **Scope** row chooses which scope to edit (global / sessions / tree / content / tree dialog), and each action row below shows its current binding. Press Enter on an action row to open its management menu: `Add key…` (a recorder — **press the key you want**, it appears as you press it, then `Enter` adds it; `Backspace` drops the last key so that multi-key sequences are recorded by pressing `g` `g` and so on; `Esc` cancels), `Remove: <key>` (drop one bound key), `Unbind (no key)` and `Reset to default`. Every edit is written at once and applies immediately (bindings are rebuilt; an unfinished multi-key sequence is dropped); the menu stays open for the next edit, and closes if the write fails. `d` (Restore defaults) on the keybindings page resets every action of the current scope to its built-in binding. Layout width is editable too.

**Key collisions are caught.** Within one scope the first binding that matches exactly takes the keys — an exact match always beats a longer sequence still waiting for its next key, so a shorter key wins whatever the order — which makes a second binding on the same keys silently **unreachable**. Adding a key (or `Reset to default`) that another action of the same scope already holds opens a menu: `Take it from <action>` (drops the key from the owner, which becomes unbound when it was its last key) or `Cancel this edit` (the draft goes back to what it was before, including an earlier unsaved change). A key that does fire but takes the keys away from another action — a `d` stolen from a later action, a `g` that makes `gg` unreachable — is written as usual and reported in the settings box after the write. A duplicate that is already in the config file does not block an unrelated edit (removing one of your own other keys, say).

**Theme** is one row showing pi's current theme; Enter opens a menu of every theme pi can load. Picking one switches pi right away — the panel and pi's interface repaint, and pi saves the choice in its own settings. If pi refuses the theme, the failed one is kept on the row (`*` marker + error) and `s` retries it; `d` gives up on it.

| Fixed key inside settings | Action |
| --- | --- |
| `h` / `←` | Focus categories (left); no effect if already focused |
| `l` / `→` | Focus the item list (right); no effect if already focused |
| `Tab` / `Shift+Tab` | Cycle categories, item list and action buttons |
| `j/k/↑/↓` | Select a category, item or button; keep selection visible |
| `Enter` | Enter the list, edit a General item, choose a keybinding scope, edit an action's binding, open the theme menu, or activate a button |
| `s` | Retry what the last write failed at (a failed save, or a theme pi refused); shown as the Retry button only while something is pending; no Tab needed |
| `d` | Confirm restoring defaults (General / Layout / current keybinding scope), or give up on a failed theme switch; no Tab needed |
| `r` | Reload the configuration; confirm before discarding a change that was not saved |
| `PageUp` / `PageDown` in the item list | Scroll a long item description (the bottom detail box only exists for items that **carry one**: layout width, every keybinding row, and the theme row once a switch failed or no theme was found; it holds the explanation alone — the row above already carries the name and value) |
| `Esc` / `q` | Exit settings; a change that was not saved offers continue editing, retry and exit, or discard with confirmation |

Close, Restore defaults and Reload are available as buttons, and Retry joins them while a write is pending; restoring defaults requires confirmation and is written at once. A child choice menu consumes keys before the settings view, and Esc cancels just that choice. To browse or edit another keybinding scope, select the **Scope** row and press Enter.

**Esc and Backspace can never be bound**, in any scope: the recorder refuses both, and a value written into `lazy-panel.json` is dropped with a warning in the footer. Esc is hard-coded by the panel (clear the search, clear the multi-select, leave the panel) before the keymap is consulted, so a binding on it could never fire; Backspace is the recorder's own "drop the last key" and what every text field needs while editing. A **modifier alone** (Ctrl / Shift / Alt / Fn) cannot be bound either — it is not a key any terminal reports, so a chord always needs a base key (`ctrl+d`). **Fn is worse than the others: it can never be part of a chord either.** It is handled below the terminal (keyboard firmware / OS driver), so what arrives is the *result* — on most laptops `Fn`+`F1` is volume-down, not `F1`, and the kitty keyboard protocol has no `fn` modifier bit at all. Turn Fn-lock on (or use another modifier) if a key seems unreachable. Everything else works, including the function keys and Delete / Home / End / PageUp / PageDown in a kitty-protocol terminal such as herdr. With a modifier they are different keys: `ctrl+backspace` is bindable.

Settings opens and closes immediately, without animation. These management keys are fixed, independent of custom keymaps, and retain their logical focus meanings on narrow terminals. The background stays blocked while settings is open, and settings itself now takes the mouse (click a category, a setting or a button). Keybinding rows show **only the selected scope's own bindings**; “No local binding” does not mean other scopes cannot bind that action. Inheritance, priority and disabled actions still determine execution, and the detail box names the scope it is describing.

Saving patches only edited fields in `lazy-panel.json` (including per-scope / per-action changes under `keymap`), preserving other settings and unknown fields. The file's own layout is kept as well — its indentation, its CRLF or LF line endings and its trailing newline (a config written on one line stays on one line) — so a hand-maintained or dotfiles copy does not turn a one-value edit into a whole-file diff; a file the panel creates itself is two-space indented with a trailing newline. Invalid files are not overwritten; reload after correcting the file. Concurrent unrelated changes are merged; a conflict on the same field or the same binding stops the write — the change stays on screen with an error and the Retry button (`s`), so fix or reload and retry. Merely opening or closing settings does not write the file — each edit is written at once, as it is made.

## Custom keybindings

```json
{
  "keymap": {
    "global":   { "help": "F1", "scope-all": ["A", "ctrl+space"], "focus-sessions": "F5" },
    "sessions": { "session-delete": "ctrl+d", "session-share": null }
  }
}
```

- A value is **one chord** or an **array of chords**. It **replaces** the action's default binding (it does not append), and `null` unbinds the action.
- **The config name is the action id** (the middle column in each table below); just place it under the matching scope — e.g. to change SESSIONS delete to `ctrl+d`: `{ "keymap": { "sessions": { "session-delete": "ctrl+d" } } }`. Each pane section's scope is in its heading: global → `global`, SESSIONS → `sessions`, TREE → `tree`, CONTENT → `content`, tree dialog → `tree-dialog` (the tables note the exceptions that belong to another scope).

- Chord syntax (`src/config/keys.ts`):
  - Single key: `j`, `?`, `/`, `1`, `tab`, `enter`, `escape`, `space`, `up`, `pageDown`, `f1`
  - Modifiers: `ctrl+d`, `shift+tab`, `alt+x`, `ctrl+shift+p` (any order)
  - An uppercase letter is shorthand for shift: `G` = `shift+g`
  - Multi-key sequences: `gg`, `yy` (written back-to-back), or space-separated `ctrl+w h`
- Pane bindings shadow the global binding of the same key (e.g. `n` is "new session" in the SESSIONS pane and "next match" elsewhere). `h` / `l` are not shadowed by any default pane binding, so switching panes works the same everywhere.
- The tree dialog resolves in the order `tree-dialog` → `tree` → `global`: its own keys (`d` `t` `u` `l` `a` `q`) shadow the pane and global bindings (`a` becomes filter instead of open-dialog, `l` becomes the "labeled-only" filter instead of "next pane", `q` becomes close-dialog instead of quit); everything else follows the tree pane's bindings.
- An invalid chord or unknown scope is skipped and shown in the footer when the panel opens.
- A multi-key sequence waits at most 1 second for the next key; `Esc` discards a half-typed sequence.
- The pane title shows the jump key bound to `focus-<pane>` (`[1] SESSIONS`), so rebinding it changes the title too.

## Global keybindings

`j` / `↓` (`move-down`) and `k` / `↑` (`move-up`) are global bindings shared by all panes and the tree dialog. To rebind or remove their defaults, configure `keymap.global`; setting them to `null` in a pane only removes that pane's override, not the inherited binding.

Help uses a fixed 28-row popup (including borders), shrinking on smaller terminals. Use `j/k/↑/↓` to select and scroll through commands. The bottom border shows “↑ More above” / “↓ More below” only when content is hidden in that direction.

| Key | Config name | Action |
| --- | --- | --- |
| `l` / `→` / `Tab` | `focus-next` | Focus the next pane |
| `h` / `←` | `focus-prev` | Focus the previous pane |
| `1` `2` `3` | `focus-sessions` / `focus-tree` / `focus-content` | Focus SESSIONS / TREE / CONTENT directly |
| `C` | `scope-current` | List scope: current folder |
| `A` | `scope-all` | List scope: all |
| `?` | `help` | Commands for the current pane: `j` / `k` / `↑` / `↓` select, `Enter` closes help and runs the selected command; `?` / `Esc` / `q` closes without running |
| `,` | `settings-open` | Open plugin settings immediately; edit and save General, Layout, Keybindings and Theme (see Plugin settings above) |
| `q` / `Ctrl+c` | `quit` | Quit the panel |
| `@` | `changelog` | Large tabbed changelog popup showing both `pi` (`/changelog`) and `pi-lazy-panel` (the bundled `CHANGELOG.md` in npm installs, or a GitHub Releases hint in git/dev checkouts): `Tab` / `Shift+Tab` / `←` / `→` / `h` / `l` (or clicking a tab) switch tabs, `j` `k` `↑` `↓` scroll, `d` / `u` half-page down / up (also `Ctrl+d` / `Ctrl+u` / `PageDown` / `PageUp`), `g` / `G` top / bottom, `Esc` / `q` / `@` close. Each tab loads on demand with a spinning square `◰ Loading changelog…`, caches its rendered lines and keeps its own scroll position. The newest version is on top (pi's own `/changelog` puts it last). Not available inside the tree dialog |
| `X` | `archive-open` | Open the archive manager from any pane (close it with `Esc` / `q`). It lists every archived session from every directory (independent of `C` / `A`); see *Archive* below. Disabled inside the tree dialog |
| `Esc` | — (built-in, not configurable) | In order: discard an unfinished keystroke → clear the current pane's search → clear the SESSIONS multi-selection → quit. Inside the archive dialog it closes the box. |
| `/` | `search` | Search the current pane (see below): the bottom search bar searches as you type, `Enter` keeps the keyword, `Esc` cancels |
| `n` / `N` | `search-next` / `search-prev` | Next / previous match of the current pane's search, wrapping around. While a search is active they take priority over the pane binding of the same key (`n` is "new session" only in SESSIONS when there is no search) |

`C` and `A` are one-way: pressing `A` again when already in *All* does nothing.

The `?` help popup lists every command, sorted by frequency of use (the most common first, e.g. `Enter` before the vim movement keys). Each executable action has its own selectable entry; aliases for the same action stay together. Help itself is a dimmed, informational row: navigation skips it and Enter cannot run it. The configured help key still closes the popup. Selection skips section headings and wrapped continuation lines, stops at either end, and scrolls into view automatically. Opening help starts at the first command. Enter runs the selected action in the current pane, including with custom or multi-key bindings; delete / fork / clone and other guarded operations still go through their normal confirmation flows. A configured single-key help binding also closes the popup. The footer only hints at a few keys per pane; the long tail (sort / info / compact / fork / clone / export / import / share / changelog) is only visible in `?`.

## Search (`/`)

lazygit-style, tracked per pane: list rows are never filtered, the cursor jumps between matches. `/` opens the current pane's `Search:` bar at the bottom; every keystroke jumps to "the first match at or after the cursor" (wrapping to the first when it hits the end), and puts the cursor back where it was when there is no match. `Enter` keeps the keyword and hands keystrokes back to the pane; `Esc` in the search bar discards the keyword and restores the cursor (also restoring the fold state in TREE). Afterwards the pane title shows `2/7 matches` (`7 matches` when the cursor is not on a match, `no matches` when there is none), the footer shows the keyword and `n next  N prev  Esc clear`, and `n` / `N` step through matches, wrapping at both ends. `Esc` in the pane ends that pane's search. Each pane keeps its own keyword, so switching panes does not lose it; only the currently focused pane's search is stepped by `n` / `N`, while the other panes' hits stay highlighted. Matched text is highlighted; the current match (the one under the cursor) is inverted to distinguish it from the other hits.

Keywords are case-insensitive and every word must appear. A bare word (with no qualifier) only matches "what names a row" (session name / preview, tree node label / body, content body); model, path, role and date all need a `key:value` qualifier (the last of a duplicate qualifier wins, an unknown key and an unparseable date are searched as bare words, and a qualifier for a field a pane does not have is ignored):

| Pane | Fields a bare word matches | Qualifiers |
| --- | --- | --- |
| SESSIONS | Session name and first-message preview (the row's title); model and working directory do not participate in bare-word matching | `name:` (name only), `model:` (model only), `path:` (working directory, full path or `~/…` form), `after:` / `before:` (last updated, `YYYY-MM-DD`); `tag:` is ignored |
| TREE | Label and body; folded rows count too. Role does not participate in bare-word matching (unlike `/tree`) | `tag:` (label only), `role:` (`user` / `assistant` / `system` / `tool`), `after:` / `before:` (node time); `name:` `model:` `path:` are ignored |
| CONTENT | The rendered message body lines (skipping the message-box header); a hit is scrolled to the top of the pane | none (qualifiers are dropped, only bare words are searched) |

Jumping to a TREE match inside a folded branch expands it, and CONTENT on the right follows the cursor as usual. The tree dialog (`a`) has its own search row, which **filters** rather than jumps; the two are independent.

## SESSIONS pane

When the panel opens, the cursor lands on the session pi currently has open (so TREE / CONTENT show the current conversation); a brand-new session that is not listed yet leaves the cursor on the first row. After toggling scope with `C` / `A` it still starts from the top. `/` searches the session name and the first-message preview, while `model:` / `path:` reach the model and working directory (see *Search* above); while that search is active `n` / `N` step through matches rather than `n` creating a new session.

| Key | Config name | Action |
| --- | --- | --- |
| `j` `k` `↑` `↓` | `move-down` / `move-up` (global) | Move the cursor |
| `gg` / `G` | `go-top` / `go-bottom` | Top / bottom |
| `J` / `K` | `scroll-content-down` / `scroll-content-up` | Scroll the CONTENT pane on the right |
| `Enter` | `session-resume` | Resume the session: pi switches to it and the panel closes. If the current conversation is running, a centered *Switch session?* box asks first, like every other confirmation: the destination sits in the title bar and the two entries say what happens — *Switch and interrupt the running conversation!* / *Stay in the current session* (cursor on the latter, `y` / `n` selects directly, `Enter` confirms the highlighted item, `Esc` cancels). Browsing or entering the current session never asks. On failure (missing file, switch cancelled) it stays with a footer message |
| `d` | `session-delete` | Delete: a centered *Delete session?* box asks Yes / No (cursor on No, `y` / `n` selects directly, `Enter` confirms the highlighted item, `Esc` cancels). Like pi's `/resume`, it moves to the system trash when the `trash` CLI exists, otherwise it unlinks directly (the footer says which); running targets are refused, including sessions running in another terminal. An idle current session gets a separate *Force-delete the current session?* confirmation, defaulting to *Keep the current session*. Confirming first opens a blank session, then removes the old file and its pin/archive metadata; the panel closes. Cancelling replacement leaves the old file intact; a removal failure is reported in the new session. Ordinary history deletion reloads the list, clamps the cursor, and updates TREE / CONTENT |
| `r` | `session-rename` | Rename in a centered box prefilled with the current name (`Enter` saves, `Esc` cancels, an empty value clears the name; equivalent to `/name` or ctrl+r in `/resume`). The list reloads and the cursor stays on that session |
| `n` | `session-new` | New session (`/new`): a centered *New session* box asks for a name (`Enter` creates, `Esc` cancels, **leaving it empty starts an unnamed session** — the `[name]` argument of `/name` is not set). pi switches to the new session and the panel closes |
| `o` | `session-fork` | Fork (`/fork`): a centered picker lists the session's user messages (cursor on the last one, matching pi's own `/fork`; `j` / `k` move, long lists scroll), and after `Enter` a *Fork session?* Yes / No box confirms (`Esc` / No returns to the picker). The fork starts **before** that message, and pi refills its text into the editor. A non-current session is switched to first; when there is no user message it reports *No messages to fork from* |
| `y` | `session-clone` | Clone (`/clone`): a *Clone session?* Yes / No box confirms (cursor on No), then the active branch is copied to a new session file and pi opens it |
| `Y` | `session-copy-last-reply` | Copy the last assistant reply to the clipboard (`/copy`): only its text fragments, skipping thinking and tool calls. As in pi 1.6, a reply that was interrupted, failed or only called tools and left no text is passed over for the answer before it; the panel stays open and the footer reports the result (*copied last reply* or *no assistant reply to copy*) |
| `Space` | `session-toggle-select` | Toggle multi-select: no marker glyph is drawn — a selected row's title is colored (accent) to stand out in a long list — and the title starts with `3 selected`. With a selection, `d` deletes them all after a single *Delete N sessions?* confirmation (skipping current / running sessions when multiple targets are selected; a single selected idle current session uses force confirmation; failures stay listed and selected, the first error goes to the footer), while `r` `o` `y` `e` `S` refuse (*cannot act on multiple sessions*). `Esc` clears the selection first and only quits on the next press |
| `p` | `session-pin` | Pin / unpin the session under the cursor (or, with a multi-selection, all selected ones): pin when any target is still unpinned, otherwise unpin. Pinned sessions are grouped at the very top of the list under a dim `── PINNED ──` rule (the rest under `── OTHERS ──`) regardless of the sort — the most recent pin sits above the earlier ones; sorting and searching still reach them, but the `C` / `A` scope filter can hide a pin from another folder (its pin is kept). Pins and archives persist together in `~/.pi/agent/lazy-panel-state.json`; archived sessions are hidden from this list (use `X`). See *Archive* below |
| `e` | `session-export` | Export (`/export`): a centered *Export as* menu picks **HTML** (the whole tree, rendered by pi's own `pi --export`) or **JSONL** (the active branch, re-importable), then an *Export to* box prefilled with pi's default path (`pi-session-<file>.html` / `session-<time>.jsonl` under pi's working directory). Relative paths and `~` work on all platforms; a directory (existing, or an input ending in `/`) uses the default filename inside it. A path that cannot be written (the session file itself, a file where a folder is needed, no write permission) is refused inside the box, which stays open with the reason under the field. `Esc` in the box returns to the menu; an existing file first asks *Overwrite file?*. Any session can be exported, not just the current one; the panel stays open and the footer says where the file went |
| `I` | `session-import` | Import (`/import`): a centered box asks for a session `.jsonl` (relative to pi's working directory, `~` allowed), an *Import and switch to it?* Yes / No box confirms, then the file is copied into the current session directory (a name clash gets a `-1` suffix), pi switches to it, and the panel closes. An empty path or a missing / empty / non-pi file is refused inside the box, which stays open with the reason under the field so the path can be corrected in place; nothing is copied |
| `S` | `session-share` | Share (`/share`): a three-entry menu — *Auto (Gist first)*, *GitHub Gist*, *Radius*. Choosing a destination is the outbound confirmation (Esc / q uploads nothing); the cursor starts on pi's `sessionShareDestination` (auto when unset). Auto prefers the gist when `gh` is logged in and falls back to Radius otherwise; an explicit choice never switches destination. Picking Radius asks about the account: signed out, the panel runs pi's `/login radius` — pick an account (OAuth) or an API key, and for an account pick browser or device code in the same menu (panel text, no pi's parentheticals); the API key is checked against the gateway before pi stores it (an invalid key is reported in the footer and nothing is saved); browser sign-in opens the browser and copies the link to the clipboard; pi's raced manual prompt opens the input box for a pasted redirect URL (localized; Esc cancels the sign-in, and the box closes by itself without cancelling when the loopback callback wins; pi falls back to a free port when its usual callback port is taken); the device code shows in a read-only notice (`y` copies, Esc cancels); the share continues after a successful login. Signed in, a *Radius* menu offers *Share to Radius* or *Sign out of Radius*; signing out deletes the locally stored credential (what `/logout radius` does) after a Yes / No confirmation — web sessions are not revoked — while sharing continues as before. These pickers show `Esc/q close` in the title bar instead of the session title. Radius posts the active branch's JSONL to pi's default gateway (canonical artifact link); the gist path renders HTML and uses `gh gist create --public=false`, requiring a logged-in GitHub CLI. A missing `gh` / both Auto destinations failing are reported in pi's wording. The link is copied to the clipboard and shown in the footer |
| `s` | `session-sort` | Cycle the sort: recent (last updated) → created (creation time) → title (by the displayed title — the name if present, otherwise the first-message preview — A–Z, empty sessions last) → threaded (forks indented under their parent) → …; the title shows the current sort and the cursor follows its session |
| `i` | `session-info` | The centered session-info box (what `/session` shows: name, model, message count, tokens, cost, created / updated, path, id); `y` copies all the text, `Esc` / `q` closes |
| `u` | `session-context-usage` | The centered context-usage box: how full the model's context window is (the number pi shows in its footer), broken down like pi-cc's `/context`. A `used / window · percent` line, a stacked color bar, then one row per category as a share of the whole window — **System prompt / Memory / Skills / Tools definition / Tool results / Context / Other / Free space** — plus a model / messages / cost summary. The current session shows the full breakdown (the prompt side comes from pi's live runtime); another session can only itemize Tool results and Context from the file, so the rest of the real request folds into *Other* (the window is looked up by model id; token-only when unknown). `j` / `k` / `↑` / `↓` selects a category; `Enter` opens its prompt in a scrollable Markdown dialog (statistics-only Other / Free space are skipped). In the prompt dialog, `j` / `k` / arrows scroll, `d` / `u` / PageDown / PageUp scroll by half a page, `g` / `G` jump to top/bottom, `y` copies the prompt, and `Esc` / `q` returns to the usage list with the selection preserved. Both dialogs keep their shortcuts in the panel footer instead of repeating them below a divider inside the box, so the box stays content-only. In the usage list, `y` copies the summary and `Esc` / `q` closes; refuses with a multi-selection |
| `c` | `session-compact` | Compact (`/compact`): a centered *Compact* box asks for an optional focus instruction (`Enter` compacts, `Esc` cancels, empty uses pi's default). After compacting the active branch of the session under the cursor, pi opens it — a non-current session is switched to first (that is "entering the conversation"). During compaction pi's own footer shows a spinner; on success the panel closes, on failure (no model, session too small, already compacted) it stays with a footer message. `c` refuses when multiple sessions are selected |

## Archive

`x` in SESSIONS archives; the global `X` opens the archive manager. Archived sessions disappear from SESSIONS but stay in pi's own `/resume`. There is no normal/archived view switch any more.

| Key | Config name | Action |
| --- | --- | --- |
| `x` (SESSIONS) | `session-archive` | Archive the cursor session, or all selected sessions. No confirmation, including batches. Archiving also removes its pin. The archived rows leave SESSIONS; `X` manages them |
| `X` (any pane) | `archive-open` | Open the archive dialog (close it with `Esc` / `q`; `X` itself only opens). It loads archived sessions from every directory regardless of the `C` / `A` scope, but starts filtered to the current project (`p` switches to all projects). Inside the tree dialog this global key is disabled (the tree dialog uses uppercase keys for its filters) |

Inside the archive dialog (fixed list keys; the footer shows them):

| Key | Action |
| --- | --- |
| `j` / `k` / `↑` / `↓`, `gg` / `G` | Move the cursor / top / bottom |
| `Enter` | Restore (unarchive) the cursor row: it goes back into SESSIONS, the dialog stays open and the row disappears from the archive list |
| `R` | Restore every archived row still visible after the live search and project filter — the counterpart of `D`, in one metadata write and one list reload. No confirmation (nothing is destroyed); the footer reports the count. Rows filtered out stay archived |
| `d` | Delete the cursor row: a *Delete session?* box asks Yes / No first, then the file is permanently removed (system trash when the `trash` CLI exists, otherwise unlink directly) and both pin/archive metadata are cleaned. Running targets are refused; a sole idle current target uses force confirmation and opens a blank session before deletion |
| `D` | Delete every archived row still visible after the live search and project filter. One confirmation names the count; current / running sessions are skipped with a note when multiple targets are visible; a sole idle current target uses force confirmation |
| `/` | Live-search the archived rows (name / preview / model / path / date, like the SESSIONS search). `Enter` leaves the search field and keeps the filter; `Esc` does the same |
| `s` | Cycle the sort: updated → created → title A–Z |
| `p` | Scope menu (titled *Scope*): *Current project* (the directory pi opened in, and the dialog's default scope) → *All projects* → every other project that appears in the archived rows |
| `Esc` / `q` | Close the dialog |

- The archive dialog is a management view, not a second SESSIONS pane: it has no TREE / CONTENT, no resume and no export. Restoring is the only way back to a normal session; use `Enter` (or double-click a row), or `R` for the whole filtered group. Search and the project filter only narrow the dialog and decide what `D` deletes / `R` restores.
- Archive is **panel-only organization**, not deletion, backup, or compaction. JSONL files and their entire trees stay untouched; pi's own `/resume` still lists them. Separately forked/cloned/imported files do not inherit the archive flag (identity is the file path, not the session UUID).
- Archiving the currently running session does not interrupt it. The panel keeps showing the normal list; when the current session is archived, the footer names `X` so it can be restored. Restoring it works like any other row.
- After archive/unarchive, the SESSIONS cursor stays on a surviving row or moves to its next neighbour (previous at the end). Empty lists clear TREE / CONTENT. Esc clears pending keys, search and selection before quitting; `q` quits directly. The archive footer names the configured global `archive-open` and `search` keys.
- State uses an atomic replacement of `lazy-panel-state.json` under the pi agent directory. The old `lazy-panel-pins.json` is read only if the new file is absent, migrated on the first successful change, and left untouched. Restart/reload **all** pi windows after upgrading so they use the same store. Corrupt/unreadable state is reported, never overwritten with an empty state; temporarily inaccessible session paths are not automatically pruned. Confirmed deletions from the panel clean both memberships, with any cleanup failure reported separately.
- Writers use a cross-process lock and merge explicit changes into the latest state rather than replacing it with an old UI snapshot. If a crashed process leaves `lazy-panel-state.json.lock`, an operation fails after five seconds and names the lock: close **all pi processes**, remove only that abandoned lock directory, then retry. Never remove a lock while a writer may still be running. Atomic rename prevents partial JSON; power-loss durability remains OS-dependent.

## TREE pane

The pane shows the tree as a collapsible outline: `▸` a folded side branch, `▾` an expanded side branch, `─` a side branch that was never continued; rows within a branch indent two columns per level (up to four levels, deeper ones replaced by `… `). Side branches are folded by default and the active branch is expanded. Filtering lives in the tree dialog (`a`), which draws the same rows with pi-style guide lines and has its own live search row to narrow the list. `/` in the pane is the jump-style search from *Search* above (label / body, `tag:` matches the label, `role:` matches the role; a match inside a folded branch is expanded). A filter chosen in the dialog is kept: the pane lists the same filtered tree and marks it in the title (`2/12 · user-only`); when the panel opens it adopts pi's own `treeFilterMode` setting (the filter `/tree` starts with).

| Key | Config name | Action |
| --- | --- | --- |
| `j` `k` `↑` `↓` | `move-down` / `move-up` (global) | Move the cursor |
| `gg` / `G` | `go-top` / `go-bottom` | Top / bottom |
| `Enter` | `tree-restore` | Restore to the node, like `/tree`: a centered menu asks *No summary / Summarize / Summarize with custom prompt* (`j`/`k`/`↑`/`↓` move, `Enter` selects, `Esc` returns to the tree); the custom prompt is a single-line input (`Enter` summarizes, `Esc` returns to the menu). Switches to the session first if needed, with the same running-conversation confirmation as SESSIONS. The summary menu is skipped when the node is itself a leaf or pi's `branchSummary.skipPrompt` is on; the switch confirmation still applies when entering another session |
| `z` | `tree-fold` | Fold / unfold the branch under the cursor: toggles on a `▸` / `▾` row, and on any row inside a branch folds that branch and jumps to its head (vim's `zc`); the trunk of a linear conversation has no foldable section |
| `y` | `tree-copy` | Copy the node text (the full text, equivalent to `Ctrl+x` in `/tree`) |
| `L` | `tree-label` | Add / edit a label in a centered dialog, like lazygit's commit popup (`Enter` saves, `Esc` cancels, an empty value deletes it; equivalent to `Shift+L` in current pi's `/tree`) |
| `T` | `tree-toggle-label-time` | Show / hide the latest label-change time inside `[label · MM-DD HH:mm]`, distinct from the message time. Shared with the full tree dialog; hidden by default, retained across session switches until the panel closes. Missing / invalid timestamps are omitted. Display only: does not modify sessions or search matching |
| `f` | `tree-filter-menu` | Open a five-row filter menu: `d` default / `t` no tool results / `u` user only / `l` labeled only / `a` all. The current filter is selected initially; `j` / `k` / arrows move, `Enter` selects, `Esc` cancels, and the five letter keys select directly. Selecting the current mode keeps it (no toggle) |
| `a` | `tree-open` | Open the tree dialog: a large popup (search row on top, rows in the middle) that shares filter and fold state with the pane; keys below and in the footer |

The filter is synchronized in both directions: choosing `u` in the pane's `f` menu opens the large dialog in user-only mode; changing filters there also changes the pane when you return. `a` opens a larger view, not an unfiltered view. Filter changes clear folds, keep the selected node or its nearest visible ancestor, and update CONTENT. The two search queries remain independent.

## Tree dialog (press `a` in the TREE pane)

A large popup of the whole tree: a search row on top, rows in the middle (pi-style guide lines, a folded row shows `⊞` at the junction). Key hints live in the panel footer only (the box does not repeat them, so there is no `?` help inside the dialog). The dialog has its own cursor; on close the pane cursor moves onto it. Keys resolve `tree-dialog` scope first, then the tree pane's, then global, so `j` `k`, `gg` `G`, `Enter`, `y`, `L`, `T`, `z` and `/` are the pane's keys (and follow their rebindings), while the dialog's own keys are under `keymap."tree-dialog"`. Switching panes (`h` `←` `→` `Tab` `1`..`3`), list scope (`C` `A`), `n` `N`, `?`, `@` and quitting the panel (`Ctrl+c`) all do nothing here.

In the table below the parenthesis after "Config name" marks which scope it belongs to (change these keys under that scope): the filter keys and the close key are in `tree-dialog`, while move / restore / copy / label / fold follow `tree` and search follows `global`.

| Key | Config name (scope) | Action |
| --- | --- | --- |
| `j` `k` `↑` `↓` | `move-down` / `move-up` (global) | Move the dialog's cursor |
| `gg` / `G` | `go-top` / `go-bottom` (tree) | Top / bottom |
| `/` | `search` (global) | Focus the search row; typing filters rows live, like `/tree`: every word must appear in the row's label / body (case-insensitive), `tag:x` narrows to the label, `role:user` to the role, `after:2026-09-01` / `before:2026-09-20` to the date. `Esc` hands keystrokes back to the list and keeps the keyword (rows stay narrowed); press `/` again to edit it, and deleting all the text clears it. `Enter` in the search row has no meaning. While a keyword is active all matches are shown (folds are cleared, like `/tree`); once the keyword is cleared or the dialog is closed the fold state is restored |
| `Enter` | `tree-restore` (tree) | Restore to that row, exactly like the pane (including the summary menu) |
| `y` | `tree-copy` (tree) | Copy that row's text |
| `L` | `tree-label` (tree) | Add / edit that row's label (the Label dialog stacks over the tree dialog) |
| `T` | `tree-toggle-label-time` (tree) | Show / hide label timestamps, shared with the TREE pane. While editing search or label text, keys belong to the input instead |
| `z` | `tree-fold` (tree) | Fold / unfold the branch under the cursor (same rules and fold state as the pane) |
| `d` `t` `u` `l` `a` | `tree-filter-default` / `tree-filter-no-tools` / `tree-filter-user` / `tree-filter-labeled` / `tree-filter-all` (tree-dialog) | Filter: default (hide accounting info) / no tool results / user only / labeled only / all; pressing `t` `u` `l` `a` again returns to default (matching pi's `Ctrl+d/t/u/l/a`). The tree is reloaded and folds are cleared, and the pane then shows the same filter |
| `Esc` / `q` | `tree-dialog-close` (tree-dialog; `Esc` is built-in and not configurable) | Close (while on the list): the pane cursor lands on the dialog's row (expanding the fold that hides it), and CONTENT follows. In the search row `Esc` only leaves the search row, and `q` is just a letter |

## CONTENT pane (read-only)

Scrolling, search, plus centering and copying the selected message (the one the TREE cursor highlights, drawn with a `›` marker).

| Key | Config name | Action |
| --- | --- | --- |
| `j` `k` `↑` `↓` | `move-down` / `move-up` (global) | Scroll |
| `gg` / `G` | `go-top` / `go-bottom` | Top / bottom |
| `zz` | `content-center` | Scroll the selected message to the middle of the pane (vim's `zz`); a no-op when the content already fits without scrolling |
| `y` | `content-copy` | Copy the selected message's full text to the clipboard (same as `y` in the TREE pane) |
| `/` | `search` (global) | Search the rendered message body (bare words only, no qualifiers); a matching line is scrolled to the top and `n` / `N` step through hits |

## Mouse

The core is still the keyboard; the mouse is only lightly supported. Both regular (default) and fullscreen TUI modes are supported: in fullscreen pi dispatches events to the panel, while in regular mode the plugin turns on SGR mouse reporting itself (needs a terminal that supports SGR, which virtually all modern terminals do; while the panel is open the terminal's own selection / scrolling is taken over, and restored on close).

| Action | Behavior |
| --- | --- |
| Wheel / three-finger up-down | Over a pane: scroll its view (a list only scrolls, it does not move the selection; CONTENT scrolls by line), without changing focus. Over a dialog: move the selection (`SelectDialog`, help, the tree dialog, settings, context usage) or scroll the text (changelog, the prompt preview) |
| Single click | Over a pane: focus moves to the pane under the pointer; clicking a list item also moves the cursor to it. In a dialog: select the row / region under the pointer (sidebar category, setting, button, tree / list row, usage category). In an input box: put the text cursor on the clicked character |
| Double-click | Same as `Enter` for the row under the pointer: enter a session, fold a TREE branch, pick a menu entry, run a help command, restore a tree node, edit a setting, run a settings button, preview a usage category. In a menu / confirmation both clicks have to land on the same entry: when a double-click opens one under the pointer, a further click only moves the cursor |
| Click outside a dialog / on its border | Nothing — a dialog never closes on a stray click |
| `press` / `move` / `drag` | Always left to the terminal, so its own text selection keeps working |



