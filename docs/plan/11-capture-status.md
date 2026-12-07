# 11 — Capture and recovery status

This status supersedes any claims in earlier review records that phase 0 is lossless,
fully reconciled, or safe to rely on after deleting host sessions.

## What exists

The OpenCode importer copies selected user text, assistant text, tool output, and compaction
summaries into SQLite. It is a useful searchable projection, not a complete archival copy.
The original OpenCode database and the existing brain backups must be preserved.

## Known gaps before the durability claim

- Schema v3 archives raw rows in the six OpenCode session, message, and part tables,
  including tool inputs and attachment references. Schema v4 copies readable local
  attachment files up to 64 MiB without following symlinks in any path component; embedded
  data remains in raw rows. The default safe mode allows only explicitly supplied roots
  (`--allow-root PATH`, repeatable); with no roots it copies no local files. Neither the source
  location, session metadata, nor /tmp grants access. Blocked, missing, oversized, and unsupported
  files are reported. `--attachments none` blocks all local files; `--attachments all` explicitly
  permits files outside the allowlist but still rejects symlinks.
  Previously archived attachment bytes are not removed by changing this policy.
  Other host tables, including todo, project, worktree and instruction_* tables, are not
  archived. Text reconstruction can omit or misattribute content.
- Existing brain traces may contain truncated or incorrectly reconstructed content from
  earlier imports. No complete source-identity and content reconciliation has been performed.
- Shorter nonempty assistant replays retain the existing text and increment a replay conflict
  count. Equal-length or longer responses replace it; length is not proof of completeness,
  and semantic reconciliation remains unresolved. Raw source versions remain archived.
- BLOBs and integers outside JavaScript safe range are represented in raw JSON with $sqlite
  type tags; consumers must decode these tags. Malformed or missing keys can still abort capture.
- A successful database integrity check or equal row counts cannot prove content fidelity.
- A backup and restore of all acknowledged writes, including spool and curated vault
  recovery, has not been implemented or tested. Daily exports are not a restore mechanism.
- The current importer runs directly against SQLite; the planned daemon, spool, vault,
  extraction, and automatic capture do not yet exist.

## Work in progress

On a scratch source snapshot, all 35,824 rows in those six tables matched archived rows
field-for-field; a second import added zero raw versions. A scratch SQLite backup passed
`quick_check` and its raw-row digest matched the original. These checks do not cover
crash injection or the live database. A later scratch import found 164 unique attachment
URLs: 152 embedded data URLs, 6 readable local files, and 6 missing local files. Local files
are captured at import time, not necessarily as they were when the message was created.

The raw archive commits first, then attachments, then all source and trace projection writes
in one transaction. A failed projection rolls back the projection but can leave raw rows and
attachments ahead; retry is idempotent. Process-kill testing at every boundary remains open.
Dry-run opens the target read-only and supports v2 without migrating. Read-only opens permit older
schemas, although queries requiring missing tables or columns may fail. Writable opens
automatically create a SQLite backup next to an existing database before schema migration;
backup or migration failure aborts the open. New databases need no migration backup.

The importer now preserves user text whitespace, retains empty user turns, and no longer
clips assistant or tool text on new imports. A regression fixture exercises a legacy-only
source and large tool output. An incomplete replay with a missing answer retains the stored
answer and its matching hash. Read-only database opens no longer silently migrate data.

These changes do not repair existing traces automatically or resolve conflicts in source
formats. Local attachment bytes are preserved only when successfully read within the selected
policy and size limit. They must be validated on snapshots before any live
re-import. Restore verification must compare identities and content, not just counts.
