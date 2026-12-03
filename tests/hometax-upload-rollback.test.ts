/**
 * 엑셀 업로드 되돌리기(rollbackUploadJob) — 되돌릴 수 있는 작업인지 가드, 되돌린 뒤 상태 표시.
 * 가짜 Supabase: hometax_collection_job 한 행만 흉내 낸다(쓰기 내역이 비어 있어 다른 테이블은 건드리지 않는다).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { rollbackUploadJob } from "../lib/hometax/upload";

function fakeSb(job: Record<string, unknown> | null) {
  const updates: Array<Record<string, unknown>> = [];
  const touched: string[] = [];
  const sb = {
    from(table: string) {
      touched.push(table);
      return {
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: job, error: null }) }) }),
        update: (v: Record<string, unknown>) => {
          updates.push(v);
          return { eq: async () => ({ error: null }) };
        },
      };
    },
  };
  return { sb: sb as unknown as SupabaseClient, updates, touched };
}
const job = (over: Record<string, unknown>) => ({ id: "j1", state: "done", source: "excel", details: { actions: [] }, file_name: "a.xlsx", ...over });

test("되돌리기 — 없는 작업·엑셀이 아닌 작업·이미 되돌린 작업·진행 중 작업은 거부", async () => {
  await assert.rejects(rollbackUploadJob(fakeSb(null).sb, "j1"), /찾을 수 없습니다/);
  for (const [over, re] of [
    [{ source: "manual" }, /엑셀 업로드 작업만/],
    [{ source: "cron" }, /엑셀 업로드 작업만/],
    [{ state: "rolled_back" }, /이미 되돌린/],
    [{ state: "running" }, /진행 중/],
    [{ state: "running", requested_at: new Date(Date.now() - 60_000).toISOString() }, /진행 중/], // 방금 시작한 작업
  ] as const) {
    const f = fakeSb(job(over));
    await assert.rejects(rollbackUploadJob(f.sb, "j1"), re);
    assert.equal(f.updates.length, 0, "거부한 작업은 상태를 바꾸지 않는다");
  }
});

test("되돌리기 — 완료·실패·끊긴(오래 '진행'인) 작업은 되돌리고 rolled_back 으로 표시", async () => {
  const longAgo = new Date(Date.now() - 10 * 60_000).toISOString();
  for (const state of ["done", "failed", "running"]) {
    const f = fakeSb(job({ state, details: state === "failed" ? null : { actions: [] }, requested_at: longAgo }));
    const r = await rollbackUploadJob(f.sb, "j1");
    assert.deepEqual({ fileName: r.fileName, writes: r.writes, kept: r.kept }, { fileName: "a.xlsx", writes: 0, kept: [] });
    assert.equal(f.updates.length, 1);
    assert.equal(f.updates[0].state, "rolled_back");
    assert.ok(f.updates[0].rolled_back_at);
    assert.deepEqual([...new Set(f.touched)], ["hometax_collection_job"]);
  }
});
