# Planned changes

## Backup file processing path

Backup files (`/backupN.json`, uploaded by the AMN Connect app) arrive at `POST /api/device/{guid}`. A file holds 100–400 node payloads. It is recognised by its numeric top-level `ts`. The change runs in three phases:

| Phase | Backup files | Live payloads |
|---|---|---|
| 1 (now) | The worker unpacks each file into node payloads (`id` added, `o` → `ts`, `"backup": true`) and queues each one as a normal job on the existing processing path. | Existing path, unchanged. |
| 2 | A new file-level path processes a whole file in one job: one duplicate query, one insert and one device update per file. Built as stages that take a list of payloads. It is checked against phase 1 by comparing the collections each path produces from the same file. | Existing path, unchanged. |
| 3 | New path. | Moved to the new path as a list of one payload. The old path is removed. |

Changes to forwarding (one webhook POST per file instead of per payload) and device updates (newest entry only) change behaviour and need a separate decision.
