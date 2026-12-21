import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  SCHEMA,
  SCHEMA_FINGERPRINT,
  VIDEO_COLUMNS,
  computeSchemaFingerprint
} from "../_lib/db.js";

const dbSource = readFileSync(new URL("../_lib/db.js", import.meta.url), "utf8");
const schemaSql = readFileSync(new URL("../../schema.sql", import.meta.url), "utf8");

/* Column names of a CREATE TABLE statement: comment lines removed, then every
   line that starts with a name followed by a type word. */
function columnsOf(createTable) {
  const body = createTable.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...body.matchAll(/^\s*"?([a-z_]+)"?\s+[A-Z]/gmu)].map((match) => match[1]);
}

/* On 2026-12-21 the embed_data column shipped in the queries without
   SCHEMA_REVISION being bumped, so migrate() never ran on the live database,
   every query naming embed_data failed with "no such column", and
   bootymansion.com showed "Couldn't load videos" until the column was added by
   hand. These checks exist so that class of outage cannot happen again. */

test("the schema fingerprint matches the structures in db.js", () => {
  assert.equal(
    SCHEMA_FINGERPRINT,
    computeSchemaFingerprint(),
    "SCHEMA, LATE_COLUMNS or LATE_INDEXES changed. Update SCHEMA_FINGERPRINT AND bump SCHEMA_REVISION — the revision is what makes a running site re-run the migration."
  );
});

test("every late column is in schema.sql and in the CREATE TABLE", () => {
  const late = [...dbSource.matchAll(/\["([a-z_]+)",\s*"ALTER TABLE videos ADD COLUMN/g)].map(
    (match) => match[1]
  );
  assert.ok(late.length >= 10, `expected late columns, found ${late.length}`);
  const createTable = SCHEMA.find((sql) => /CREATE TABLE IF NOT EXISTS videos/.test(sql));
  assert.ok(createTable, "SCHEMA must create the videos table");
  const created = columnsOf(createTable);
  const inSchemaSql = columnsOf(schemaSql.slice(schemaSql.indexOf("CREATE TABLE")));
  for (const name of late) {
    assert.ok(created.includes(name), `the CREATE TABLE in db.js is missing ${name}`);
    assert.ok(inSchemaSql.includes(name), `schema.sql is missing ${name}`);
  }
});

test("embed_data exists everywhere a query names it (the 2026-12-21 regression)", () => {
  assert.match(schemaSql, /embed_data TEXT NOT NULL DEFAULT ''/);
  assert.match(dbSource, /\["embed_data",\s*"ALTER TABLE videos ADD COLUMN embed_data TEXT NOT NULL DEFAULT ''"\]/);
  /* VIDEO_COLUMNS is the joined SELECT list — embed_data must be one item. */
  assert.ok(
    /(^|,\s*)embed_data(,|$)/.test(VIDEO_COLUMNS),
    "VIDEO_COLUMNS must select embed_data"
  );
  assert.match(dbSource, /const SCHEMA_REVISION = "\d{4}-\d{2}-\d{2}\.\d+"/);
});
