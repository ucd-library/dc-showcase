# Elasticsearch schema changes

Each ES model (`application`, `collection`, `item` and `page-search`) has versioned indexes named `<model>-<version>` (e.g. `item-2.0.0`). Every model shares one version.

- **Reads:** the site reads `<model>-<ES_SCHEMA_VERSION>` directly. There's no read alias.
- **Writes:** argonath writes through the `<model>-write` alias, and so does the site (item counts, roles).

## Where the schema lives

- The mappings live in `services/client/models/*/schema.json`, plus the analysis settings in `lib/es-model.js` and the models' `getDefaultIndexConfig` overrides. GitHub only keeps the current schema.
- `services/client/models/version.txt` is the version those files describe. Bump it with every schema change.
- The init (`bin/init-cask.js`, run by `dcs-prod-init` in prod and argonath-deployment's `cmds/local-dev/init-services.sh` locally) writes each model's full index config (settings + mappings, `_meta.version` set) to CaskFS at `<CASK_GOLD_BASE_PATH>/elasticsearch/<version>/<model>.json`. Files already there are skipped if they match. If they differ, init fails: the schema changed without a version bump.
- argonath's `es_migrate_2_create_write_index` dagster job creates the new indexes from those CaskFS files.
- The first time, when no write alias exists, `bin/init-es.js` (or dev startup) creates `<model>-<models/version.txt>` and points `<model>-write` at it.

## Startup checks

The client checks the indexes on every startup and won't start if:
- `<model>-<ES_SCHEMA_VERSION>` doesn't exist.
- `<model>-<models/version.txt>` doesn't exist. This code's schema change hasn't been run through `es_migrate_2_create_write_index` yet.
- `<model>-write` is missing, points at more than one index, or points at a version older than `ES_SCHEMA_VERSION` (new writes wouldn't be read).
- From major 2 on, `<model>-<ES_SCHEMA_VERSION>` holds more than `ES_MAX_STALE_DOCS` (default 0) docs the ETL hasn't rebuilt for that major (see below). The reindex after a major bump hasn't finished.

It logs a warning while `ES_SCHEMA_VERSION` is behind `models/version.txt`, which is expected during a migration, and while stale docs are within `ES_MAX_STALE_DOCS`.

## Major versions and the ETL

A major bump means argonath's ETL (`digtk/lib/showcase_index.py`) builds something new, so copying the old docs isn't enough.
- Every doc argonath writes to item, collection and page-search carries `schemaMajor`: the major of the index the write alias pointed at. `_reindex` copies keep their old stamp, so the site can tell copies from rebuilt docs.
- The stale check only runs for models whose `schema.json` maps `schemaMajor`. It skips major 1, whose docs may predate stamping.
- argonath's `MAX_SCHEMA_MAJOR` (in `showcase_index.py`) is the highest major its ETL builds for. Bump it with the ETL change. `es_migrate_2_create_write_index` refuses a major above it, and indexing refuses to write to one, so docs can't be stamped by ETL code that predates the bump.
- `digtk showcase es check-migrated -s 2.0.0`, or the `es_migrate_3_check_migrated_docs` dagster job, counts the docs still waiting to be rebuilt.

## Changing a mapping

1. Edit the schema and bump `models/version.txt` (e.g. `1.0.0` -> `2.0.0`). Leave `ES_SCHEMA_VERSION` on the old version. For a major bump, first deploy argonath with the ETL change and `MAX_SCHEMA_MAJOR` raised to the new major.
2. Run the init so the new index configs land in CaskFS (`elasticsearch/2.0.0/`). In prod that's the `dcs-prod-init` Job. Locally, run `node bin/init-cask.js` in the client container. Until step 3 runs, the new client fails its startup check, so in prod run the init Job before rolling out the client.
3. In argonath's dagster, run `es_migrate_2_create_write_index` with `schema_version` `2.0.0`. It:
   - pauses the sensors that write ES (`item_queue`, `gold_dcs_collection_rollup_trigger`, `bronze_collection_cask_audit`) and waits for running writer jobs to finish
   - creates `<model>-2.0.0` for every model from the CaskFS index configs
   - switches every write alias at once
   - copies the previous write indexes in with `_reindex`, never overwriting docs argonath has written since
   - compares doc counts
4. For a major bump, run `gold_dcs_reindex_collection` for every collection, then `es_migrate_3_check_migrated_docs` with `2.0.0` until it reports 0 stale docs.
5. Deploy the client with the new code. It still reads `<model>-1.0.0`.
6. Check the new indexes, for example in Kibana. Then set `ES_SCHEMA_VERSION=2.0.0` on the client (dc-showcase-deployment `kustomize/dcs-client`, or `compose/local-dev` locally) and redeploy. To roll back reads, set it back to `1.0.0`.

   To abandon the migration instead, run `es_migrate_4_update_write_index` with the old version. It pauses the same sensors, waits for writer jobs, and switches every write alias back at once. Anything ingested since step 3 only reached the new indexes, so reindex those collections afterwards. To retry the same version later, delete the new indexes with `es_migrate_5_delete_indexes` or run step 3 with `force`.
7. Once every client replica reads the new version, run `es_migrate_5_delete_indexes` with the old version. Nothing else protects the index the site reads, so check `ES_SCHEMA_VERSION` first.

Pick the version with semver in mind:
- **major:** argonath's ETL builds new or changed fields, with or without a mapping change. The copy isn't enough: reindex every collection (step 4). The client won't start on it until the docs are rebuilt.
- **minor:** a mapping or analyzer change that the copy covers.
- **patch:** a settings-only change.

The same steps run from a shell: `digtk showcase es state | create-indexes -s 2.0.0 | set-alias -s 2.0.0 | copy --source-version 1.0.0 --wait | compare --source-version 1.0.0 | check-migrated -s 2.0.0 | delete-indexes -s 1.0.0 --yes`. For a legacy `<model>-<timestamp>` source index, pass `--source-index item-1796318256761` (one per model) instead of `--source-version`.

The sensors resume when the job succeeds; incoming Preservica changes wait in the CaskFS audit log and job queue until then. If it fails after switching the write aliases, they stay paused: re-execute it from failure, or point write back with `es_migrate_4_update_write_index` (or `set-alias -s <old version>`). Writer jobs launched by hand aren't paused, and running the shell steps above doesn't pause anything.

## Moving from timestamp indexes

An environment still on `<model>-<timestamp>` indexes behind `-read`/`-write` aliases needs one migration onto `1.0.0` before the new client starts:
1. Run the init Job so `elasticsearch/1.0.0/` is in CaskFS. It leaves the existing write aliases alone.
2. Run `es_migrate_2_create_write_index` with `schema_version` `1.0.0`. It copies from whatever the write aliases point at.
3. Deploy the client with `ES_SCHEMA_VERSION=1.0.0`.
4. Remove the old `<model>-read` aliases and delete the timestamp indexes (`digtk showcase es delete-indexes --index <name> --yes`).
