import { test } from "node:test";
import assert from "node:assert/strict";
import { canUploadHometaxExcel, HOMETAX_CASE_LABEL } from "../lib/hometax/upload-shared";

test("엑셀 업로드 — 허용 계정만(대소문자·공백 무시)", () => {
  assert.equal(canUploadHometaxExcel("soongon@gmail.com"), true);
  assert.equal(canUploadHometaxExcel("  Soongon@Gmail.com "), true);
  assert.equal(canUploadHometaxExcel("other@gmail.com"), false);
  assert.equal(canUploadHometaxExcel("soongon@gmail.com.evil.com"), false);
  assert.equal(canUploadHometaxExcel(""), false);
  assert.equal(canUploadHometaxExcel(null), false);
  assert.equal(canUploadHometaxExcel(undefined), false);
});

test("엑셀 업로드 — 대사 케이스마다 화면 라벨이 있다", () => {
  const buy = ["P_link", "P_nts", "P_group", "P_create", "R_create", "K_pending", "D_modify", "D_dup", "D_deleted", "S_skip"];
  const sell = ["B_popbill", "A_link", "D_modify", "X_amount", "N_missing", "D_dup", "D_deleted", "S_skip", "E_system_only"];
  for (const c of [...buy, ...sell]) assert.ok(HOMETAX_CASE_LABEL[c], `라벨 없음: ${c}`);
});

test("엑셀 업로드 — 올린 화면과 방향이 다른 파일은 막는다(섞인 파일은 통과)", async () => {
  const { assertDirection } = await import("../lib/hometax/upload");
  const parsed = (dirs: string[]) => ({ rows: dirs.map((direction) => ({ insert: { direction } })) }) as never;
  assert.throws(() => assertDirection(parsed(["buy", "buy"]), "sell"), /매입 화면에서/);
  assert.throws(() => assertDirection(parsed(["sell"]), "buy"), /매출 화면에서/);
  assert.doesNotThrow(() => assertDirection(parsed(["sell", "buy"]), "sell"));
  assert.doesNotThrow(() => assertDirection(parsed(["buy"]), "buy"));
  assert.doesNotThrow(() => assertDirection(parsed(["buy"]), undefined));
});

test("작업 방향 — 올린 화면이 있으면 그 방향, 없으면 행이 많은 쪽(같으면 매입)", async () => {
  const { jobDirection } = await import("../lib/hometax/upload-shared");
  const rows = (sell: number, buy: number) => [
    ...Array.from({ length: sell }, () => ({ insert: { direction: "sell" as const } })),
    ...Array.from({ length: buy }, () => ({ insert: { direction: "buy" as const } })),
  ];
  assert.equal(jobDirection(rows(0, 5)), "buy");
  assert.equal(jobDirection(rows(5, 0)), "sell");
  assert.equal(jobDirection(rows(1, 9)), "buy"); // 매입 파일에 매출 한 줄이 섞여도 매입 이력으로
  assert.equal(jobDirection(rows(3, 3)), "buy");
  assert.equal(jobDirection(rows(9, 1), "buy"), "buy"); // 올린 화면이 우선
});

test("끊긴 작업 — '진행'으로 5분 넘게 남은 작업만", async () => {
  const { isStalledJob, HOMETAX_JOB_STALE_MS } = await import("../lib/hometax/upload-shared");
  const now = Date.parse("2026-12-03T03:00:00Z");
  const at = (ms: number) => new Date(now - ms).toISOString();
  assert.equal(isStalledJob({ state: "running", requested_at: at(HOMETAX_JOB_STALE_MS + 1000) }, now), true);
  assert.equal(isStalledJob({ state: "running", requested_at: at(60_000) }, now), false);
  assert.equal(isStalledJob({ state: "done", requested_at: at(HOMETAX_JOB_STALE_MS * 2) }, now), false);
  assert.equal(isStalledJob({ state: "running", requested_at: null }, now), false);
});

test("반영 도중 실패 — 그때까지 쓴 내역이 넘겨 준 배열에 남는다(되돌리기용)", async () => {
  const { applyReconcile } = await import("../lib/hometax/reconcile");
  // 가짜 Supabase: 수집본 조회는 비어 있고, 첫 묶음(200건) 저장은 성공·둘째 묶음에서 실패한다.
  let inserts = 0;
  const sb = {
    from: () => ({
      select: () => ({ in: async () => ({ data: [], error: null }) }),
      insert: async () => (++inserts === 1 ? { error: null } : { error: { message: "boom" } }),
    }),
  };
  const rows = Array.from({ length: 250 }, (_, i) => ({ rowNo: i, insert: { nts_confirm_num: `N${i}`, direction: "sell" }, collectType: null, popbillMatched: null }));
  const actions: Array<{ type: string }> = [];
  await assert.rejects(
    applyReconcile(sb as never, "sl", rows as never, { decisions: [], systemOnly: [], summary: {} } as never, "job1", undefined, actions as never),
    /수집본 저장 실패: boom/,
  );
  assert.equal(actions.length, 200, "실패 전에 저장한 200건은 기록에 남아야 한다");
  assert.ok(actions.every((a) => a.type === "invoice_insert"));
});
