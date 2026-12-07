---
'expo-sqlite': patch
---

[Web] Add files to the OPFS file pool before each request. Before, the pool held six files and every database and every journal took one, so the sixth database in a browser profile failed with `unable to open database file`. When the pool still cannot hold a file, the error now says how many pool files are in use. Finalizing a statement now reports the SQLite error instead of `Error finalizing statement`, and a journal that failed to open no longer throws a `TypeError` inside SQLite. `deleteDatabaseAsync()` now also deletes the database's journal, as on Android and iOS.
