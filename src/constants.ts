/**
 * Project-wide constants.
 */

/** Extension identifier used for status/widget keys and log prefixes. */
export const EXTENSION_ID = "lazy-panel";

/**
 * pi's `DEFAULT_RADIUS_GATEWAY`, used for both uploading a shared session and
 * checking an API key. pi's own `/share` hardcodes it too (it does not read a
 * custom gateway from models.json), so the panel stays consistent.
 */
export const RADIUS_GATEWAY = "https://radius.pi.dev";

/** Slash command that opens the panel: `/lazy-panel`. */
export const COMMAND_NAME = "lazy-panel";

/**
 * Default pi-level shortcut that opens the panel. Registered once when the
 * extension loads, so it only fires in pi's editor (never inside the panel).
 * Users can override it with `openShortcut` in the config or disable it with
 * `null`; a change takes effect after pi's `/reload`.
 *
 * 打开面板的 pi 全局快捷键默认值（用户配置 `openShortcut` 可覆盖，`null` 关闭）。
 */
export const DEFAULT_OPEN_SHORTCUT = "alt+l";

/** Name of the optional user config file inside the pi agent directory. */
export const CONFIG_FILE_NAME = "lazy-panel.json";

/**
 * Name of the file that stores the pinned sessions inside the pi agent
 * directory. Kept separate from the hand-edited config (CONFIG_FILE_NAME) and
 * from the session .jsonl files (whose entries are append-only), because pins
 * are runtime state the plugin rewrites on every `p`.
 */
export const PINS_FILE_NAME = "lazy-panel-pins.json";

/** Layout ratio for the left column (sessions + tree) vs. the right column (content). */
export const LEFT_COLUMN_RATIO = 0.25;
export const LEFT_COLUMN_RATIO_MIN = 0.15;
export const LEFT_COLUMN_RATIO_MAX = 0.6;

/** Identifiers for the three focusable panes. */
export const PANE_IDS = ["sessions", "tree", "content"] as const;

/**
 * Sort orders of the sessions pane in the order `s` cycles through them:
 * recent (last update) → created → title (by the title the pane shows — name,
 * else first-message preview — A–Z, empty sessions last) → threaded (forks
 * indented under their parent, like pi's /resume). pi's "fuzzy" order only
 * means something with a search query, so it is not offered here.
 */
export const SESSION_SORT_MODES = ["recent", "created", "title", "threaded"] as const;

/** Changelog tabs in the `@` dialog, in left-to-right order. */
export const CHANGELOG_SOURCES = ["pi", "plugin"] as const;

/** GitHub Releases URL of this plugin, shown when the local package has no CHANGELOG.md (git / dev installs). */
export const PLUGIN_RELEASES_URL = "https://github.com/JessieChan0730/pi-lazy-panel/releases";

/**
 * Key scope of the full tree dialog (`a` in the tree pane). Its bindings sit on
 * top of the tree pane's, which sit on top of the global ones.
 *
 * 树对话框自己的键位 scope：对话框里先查这一层，再查 tree 面板，最后 global。
 */
export const TREE_DIALOG_SCOPE = "tree-dialog" as const;

/** Every key scope of the keymap, in the order the user file lists them. */
export const KEY_SCOPES = ["global", ...PANE_IDS, TREE_DIALOG_SCOPE] as const;

/**
 * Spinner frames for footer progress — a rotating square (正方形旋转). Kept here
 * so slow operations (branch summary, compaction, the changelog dialog) share
 * the same look. The progress text itself is localised via i18n (status.*).
 */
export const SPINNER_FRAMES = ["◰", "◳", "◲", "◱"] as const;

/** How fast the footer spinner advances one frame. */
export const SPINNER_INTERVAL_MS = 120;

/**
 * Frames of the SESSIONS "running" marker: the braille spinner pi-tui's Loader
 * draws next to pi's own "Working…", at the same pace, so the row reads as the
 * same activity. (pi-tui does not export its frames, hence the copy.)
 *
 * 和 pi 主界面的运行指示同一套点阵转圈、同一个节奏，一眼看得出是同一件事。
 */
export const RUNNING_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

/** How fast the running marker advances one frame (pi-tui Loader's default). */
export const RUNNING_INTERVAL_MS = 80;
