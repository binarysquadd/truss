// Runs against a real Postgres when TEST_DATABASE_URL points at a throwaway one, and is skipped otherwise.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";

const URL_ = process.env.TEST_DATABASE_URL;
const opts = { skip: URL_ ? false : "TEST_DATABASE_URL is not set" };
const DB = "truss_agent_db_test";
let state, main, db, agentPool;

before(async () => {
  if (!URL_) return;
  state = await import("../../src/lib/state.js");
  state.setActiveDatabaseUrl(URL_);
  state.setPool(state.buildPool(URL_));
  main = state.getPool();
  await main.query(`drop database if exists ${DB}`);
  await main.query(`create database ${DB}`);
  db = state.getPoolForDatabase(DB);
  await db.query(`create schema truss_internal; create table truss_internal.hidden(i int);
    create table notes(id serial primary key, body text); insert into notes(body) values ('a');
    alter table notes enable row level security;
    create function plant() returns int language sql security definer as $$ insert into notes(body) values ('planted') returning 1 $$;`);
  ({ agentPool } = await import("../../src/lib/agent-db.js"));
});
after(async () => {
  if (!URL_) return;
  await db.end();
  await main.query(`drop database ${DB} with (force)`);
  await main.end();
});

const logins = async () => Number((await main.query("select count(*) from pg_roles where rolname like 'truss_agent_s_%'")).rows[0].count);
const settle = async () => { for (let i = 0; i < 50 && (await logins()) > 0; i++) await new Promise((r) => setTimeout(r, 100)); return logins(); };

test("a read agent sees every row and can change nothing, not even through a function", opts, async () => {
  const agent = agentPool(DB, "read", "r");
  assert.equal((await agent.query("select * from notes")).rows.length, 1);
  for (const sql of [
    "insert into notes(body) values ('x')", "delete from notes", "select plant()", "create table t(i int)", "create temp table t(i int)",
    "select nextval('notes_id_seq')", "select * from truss_internal.hidden", "set role postgres", "set session authorization postgres",
    "reset role; reset session authorization; delete from notes", "set default_transaction_read_only = off; delete from notes",
    "begin read write; delete from notes; commit", "copy notes to '/tmp/x'", "copy notes to program 'id'", "select pg_read_file('/etc/passwd')", "select * from pg_authid",
  ]) await assert.rejects(agent.query(sql), sql);
  assert.equal((await db.query("select count(*)::int n from notes")).rows[0].n, 1);
  assert.equal(await settle(), 0);
});

test("a write agent changes rows, but not tables or roles", opts, async () => {
  const agent = agentPool(DB, "write", "w");
  assert.equal((await agent.query("insert into notes(body) values ('b') returning id")).rows.length, 1);
  assert.equal((await agent.query("delete from notes where body = 'b'")).rowCount, 1);
  for (const sql of ["create table t(i int)", "drop table notes", "alter table notes add x int", "truncate notes", "alter role current_user superuser", "create role x", "select * from truss_internal.hidden"]) {
    await assert.rejects(agent.query(sql), sql);
  }
  await db.query("create table later(i int)");
  assert.equal((await agent.query("select * from later")).rows.length, 0);
  assert.equal(await settle(), 0);
});

test("logins go away after parallel queries and after a session that leaves things behind", opts, async () => {
  const agent = agentPool(DB, "write", "p");
  await Promise.all(Array.from({ length: 12 }, () => agent.query("select 1")));
  await agent.query("create temp table left_over(i int)");
  await agent.query("select lo_create(0)");
  assert.equal(await settle(), 0);
});

test("a write agent is refused where anyone may create objects", opts, async () => {
  await db.query("grant create on schema public to public");
  await assert.rejects(agentPool(DB, "write", "o").query("select 1"), /REVOKE CREATE/);
  await db.query("revoke create on schema public from public");
});
