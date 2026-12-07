# Elasticsearch schema changes

The site reads `<model>-read` and argonath writes `<model>-write` for every ES model: `application`, `collection`, `item` and `page-search`. Each alias points at a versioned index, named `<model>-<version>` (e.g. `item-2.0.0`).

## Where the schema lives

- The mappings live in `services/client/models/*/schema.json`, plus the analysis settings in `lib/es-model.js` and the models' `getDefaultIndexConfig` overrides.
- On startup in dev, and in the prod init job (`bin/init-es.js`), the client registers each model's ES index template: `<model>`, matching `<model>-*`. Re-deploying updates the templates. Existing indexes don't change.
- The first time, when no aliases exist, init creates `<model>-1.0.0` (`ES_INITIAL_SCHEMA_VERSION`) and points both aliases at it.

There's no version number in this repo. The version is chosen when argonath's dagster jobs run.

## Changing a mapping

1. Edit the schema and deploy the client. In local dev, restart it. Check the template with `GET /_index_template/item`.
2. In argonath's dagster, run `es_schema_create_write_index` with `schema_version` set to the next version (e.g. `2.0.0`). It:
   - pauses the sensors that write ES (`item_queue`, `gold_dcs_collection_rollup_trigger`, `bronze_collection_cask_audit`) and waits for running writer jobs to finish
   - creates `<model>-2.0.0` for every model; ES applies the template's mappings
   - switches every write alias at once
   - copies the old indexes in with `_reindex`, never overwriting docs argonath has written since
   - compares doc counts
3. Check the new indexes, for example in Kibana, then run `es_schema_update_read_index` with the same version. Every read alias switches at once. To roll back, run it with the previous version.

   To abandon the migration instead, run `es_schema_update_write_index` with the old version. It pauses the same sensors, waits for writer jobs, and switches every write alias back at once. Anything ingested since step 2 only reached the new indexes, so reindex those collections afterwards. To retry the same version later, delete the new indexes with `es_schema_delete_indexes` or run step 2 with `force`.
4. Run `es_schema_delete_indexes` with the old version.

Pick the version with semver in mind:
- **major:** the new mapping needs fields argonath generates. The copy isn't enough; run `gold_dcs_reindex_collection` for every collection before updating the read index.
- **minor:** a mapping or analyzer change that the copy covers.
- **patch:** a settings-only change.

The same steps run from a shell: `digtk showcase es-schema state | create-indexes -s 2.0.0 | set-alias write -s 2.0.0 | copy --wait | compare | set-alias read -s 2.0.0 | delete-indexes -s 1.0.0 --yes`.

The sensors resume when the job succeeds; incoming Preservica changes wait in the CaskFS audit log and job queue until then. If it fails after switching the write aliases, they stay paused: re-execute it from failure, or point write back with `es_schema_update_write_index` (or `set-alias write -s <old version>`). Writer jobs launched by hand aren't paused, and running the shell steps above doesn't pause anything.
