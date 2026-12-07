# Changelog

## [0.1.2] - 2026-12-07

- Added LINUX DO community link to `README.md` and `README.zh-CN.md`.

## [0.1.1] - 2026-12-07

- Initial release of `pi-context-freehand` for Pi 1.7.0+.
- Added the `context_freehand` model tool (`inspect`, `shorten`, `drop`, `handoff`, `recall`) backed by Pi's native `context_edit` and `compaction` session entries.
- Attached per-turn `[context_freehand]` status lines to tool results while keeping raw session history intact for `recall` and `/tree`.
- Disabled Pi threshold auto-compaction by default (re-enable with `--freehand-auto-compact`) while keeping overflow recovery and `/compact` active.
- Added `/freehand` and `/freehand status` commands to inspect active/raw branch context size, cache hit rate, spend, and edit statistics.
