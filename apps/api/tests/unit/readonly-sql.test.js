import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { prepareReadOnlySql, isTransactionControl } from "../../src/lib/readonly-sql.js";

describe("prepareReadOnlySql", () => {
  it("accepts reads, with leading comments and a trailing semicolon", () => {
    for (const sql of ["select 1;", "-- top users\nSELECT 1", "/* a */ -- b\n with x as (select 1) table x", "values (1)"]) {
      assert.equal(prepareReadOnlySql(sql, 10).limited, true, sql);
    }
    assert.deepEqual(prepareReadOnlySql("SHOW work_mem;", 10), { text: "SHOW work_mem", limited: false });
  });

  it("keeps a trailing comment from breaking the row limit", () => {
    assert.match(prepareReadOnlySql("select 1 -- hi", 5).text, /-- hi\n\) AS _truss_q LIMIT 6$/);
  });

  it("rejects writes, including ones hidden behind comments", () => {
    for (const sql of ["", "delete from t", "/* select */ drop table t", "-- select\nupdate t set a=1", "commit", "set role x", "do $$ begin end $$"]) {
      assert.throws(() => prepareReadOnlySql(sql, 10), { statusCode: 400 }, sql);
    }
  });
});

describe("isTransactionControl", () => {
  it("spots statements that would end a dry run early", () => {
    for (const sql of ["COMMIT", " -- x\n end", "/* */rollback", "begin", "set transaction read write"]) assert.equal(isTransactionControl(sql), true, sql);
    for (const sql of ["select 1", "create index commit_idx on t(a)", "set local work_mem = '1MB'"]) assert.equal(isTransactionControl(sql), false, sql);
  });
});
