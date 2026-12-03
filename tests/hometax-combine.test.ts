/**
 * 합산 발행(여러 납품을 한 장으로 발행한 홈택스 계산서) — 순수 계산(lib/hometax/combine)과 업로드 판정(planReconcile)의 가드.
 * 가짜 Supabase: 어떤 필터를 걸어도 테이블별로 준비한 행을 그대로 돌려준다(판정 로직만 본다).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { findExactSubset, inCombineWindow, linkTolerance, planSplit, type LinkSale } from "../lib/hometax/combine";
import { planReconcile } from "../lib/hometax/reconcile";
import type { ExcelInvoiceRow } from "../lib/hometax/excel";

test("합계가 맞는 묶음 — 하나뿐일 때만 돌려준다", () => {
  const items = [
    { id: "a", total: 1_100_000 },
    { id: "b", total: 2_200_000 },
    { id: "c", total: 550_000 },
  ];
  assert.deepEqual(findExactSubset(items, 3_300_000)?.sort(), ["a", "b"]);
  assert.deepEqual(findExactSubset(items, 3_850_000)?.sort(), ["a", "b", "c"]);
  assert.deepEqual(findExactSubset(items, 550_000), ["c"]);
  assert.equal(findExactSubset(items, 3_000_000), null, "맞는 묶음 없음");
  // 같은 금액 매출이 섞여 묶음이 여럿이면 어느 쪽인지 모른다
  assert.equal(findExactSubset([...items, { id: "d", total: 1_100_000 }], 3_300_000), null);
  assert.equal(findExactSubset([], 100), null);
  assert.equal(findExactSubset(items, -550_000), null);
});

test("합산 발행 범위 — 작성일 92일 전부터 10일 뒤까지", () => {
  assert.equal(inCombineWindow("2026-11-05", "2026-11-30"), true);
  assert.equal(inCombineWindow("2026-12-05", "2026-11-30"), true);
  assert.equal(inCombineWindow("2026-12-20", "2026-11-30"), false);
  assert.equal(inCombineWindow("2026-08-01", "2026-11-30"), false);
});

const sale = (id: string, total: number, over: Partial<LinkSale> = {}): LinkSale => {
  const supply = Math.round(total / 1.1);
  return { id, doc_no: `D-${id}`, ordered_on: "2026-11-10", subtotal_krw: supply, vat_krw: total - supply, total_krw: total, settled: false, ...over };
};

test("나눠 기록 — 합계가 같으면 매출 금액 그대로, 조정 없음", () => {
  const sales = [sale("a", 1_100_000), sale("b", 2_200_000, { ordered_on: "2026-11-20" })];
  const p = planSplit({ supply: 3_000_000, vat: 300_000, total: 3_300_000 }, sales)!;
  assert.equal(p.needsAdjust, false);
  assert.equal(p.primaryId, "b", "가장 최근 매출이 대표");
  assert.deepEqual(p.parts.map((x) => x.total), [1_100_000, 2_200_000]);
});

test("나눠 기록 — 차액은 대표 매출(미수금 중 가장 최근)이 가져가고, 몫을 합치면 계산서 금액", () => {
  const sales = [sale("a", 1_100_000), sale("b", 2_200_000, { ordered_on: "2026-11-20", settled: true })];
  const inv = { supply: 3_010_000, vat: 301_000, total: 3_311_000 };
  const p = planSplit(inv, sales)!;
  assert.equal(p.primaryId, "a", "수금완료 매출보다 미수금 매출을 고친다");
  assert.equal(p.needsAdjust, true);
  assert.equal(p.withinTolerance, true);
  assert.deepEqual(p.diff, { supply: 10_000, vat: 1_000, total: 11_000 });
  const sum = (k: "supply" | "vat" | "total") => p.parts.reduce((n, x) => n + x[k], 0);
  assert.deepEqual({ supply: sum("supply"), vat: sum("vat"), total: sum("total") }, inv);
  for (const x of p.parts) assert.equal(x.total, x.supply + x.vat, "몫마다 합계 = 공급가액 + 세액");
});

test("나눠 기록 — 합계는 같고 공급가액·세액만 1원 어긋나도 맞춘다 / 한도 밖은 표시", () => {
  const p = planSplit({ supply: 3_000_001, vat: 299_999, total: 3_300_000 }, [sale("a", 1_100_000), sale("b", 2_200_000)])!;
  assert.equal(p.diff.total, 0);
  assert.equal(p.needsAdjust, true);
  const far = planSplit({ supply: 5_000_000, vat: 500_000, total: 5_500_000 }, [sale("a", 1_100_000)])!;
  assert.equal(far.withinTolerance, false);
  assert.equal(linkTolerance(500_000), 100_000);
  assert.equal(linkTolerance(5_000_000), 500_000);
  assert.equal(planSplit({ supply: 1, vat: 0, total: 1 }, []), null);
});

// ---- planReconcile 가드 ----
const PARTNER = { id: "p1", name: "대한건설", business_no: "1234567890" };
function fakeSb(tables: Record<string, unknown[]>): SupabaseClient {
  const builder = (rows: unknown[]) => {
    const b: Record<string, unknown> = {};
    const chain = () => b;
    for (const m of ["select", "eq", "neq", "is", "in", "gte", "lte", "not", "order", "limit"]) b[m] = chain;
    b.then = (ok: (v: { data: unknown[]; error: null }) => unknown) => Promise.resolve({ data: rows, error: null }).then(ok);
    return b;
  };
  return { from: (t: string) => builder(tables[t] ?? []) } as unknown as SupabaseClient;
}
const sysSale = (id: string, total: number, ordered_on: string) => ({
  id, doc_no: `S-${id}`, ordered_on, delivered_on: ordered_on, total_krw: total, subtotal_krw: Math.round(total / 1.1), vat_krw: total - Math.round(total / 1.1),
  is_documented: true, tax_doc_type: "tax_invoice_electronic", status: "delivered", settled_on: null, partner_id: PARTNER.id, partner: { name: PARTNER.name, business_no: PARTNER.business_no },
});
const invoiceRow = (total: number, write_date = "2026-11-30"): ExcelInvoiceRow =>
  ({
    rowNo: 1,
    collectType: null,
    popbillMatched: null,
    insert: {
      book: "sl", direction: "sell", nts_confirm_num: "202611304100000012345678", kind: "tax_invoice", modify_code: null, orig_nts_confirm_num: null, write_date,
      supplier: { biz_no: "1112233333", name: "우리" }, invoicee: { biz_no: PARTNER.business_no, name: PARTNER.name },
      supply_amount: Math.round(total / 1.1), tax_amount: total - Math.round(total / 1.1), total_amount: total, item_summary: "철근",
    },
  }) as unknown as ExcelInvoiceRow;
const plan = (sales: unknown[], total: number, opts?: { forceCreate?: boolean }, taxInvoices: unknown[] = []) =>
  planReconcile(fakeSb({ sale: sales, tax_invoice: taxInvoices, partner: [PARTNER] }), "sl", [invoiceRow(total)], new Map(), opts).then((r) => r.decisions[0]);

test("업로드 판정 — 미발행 매출 여러 건의 합계가 계산서와 같으면 매출을 만들지 않고 '기존 매출 확인'", async () => {
  const d = await plan([sysSale("a", 1_100_000, "2026-11-05"), sysSale("b", 2_200_000, "2026-11-18")], 3_300_000);
  assert.equal(d.case, "C_combine");
  assert.equal(d.status, "candidate");
  assert.match(d.note, /미발행 매출 2건의 합계가 계산서와 같음/);
  assert.deepEqual(d.candidates?.map((c) => c.doc_no).sort(), ["S-a", "S-b"]);
});

test("업로드 판정 — 합계가 안 맞아도 가까운 미발행 매출이 있으면 만들지 않는다 / 사람이 [새 매출로 생성]하면 만든다", async () => {
  const sales = [sysSale("a", 1_100_000, "2026-11-05"), sysSale("b", 2_200_000, "2026-11-18")];
  const d = await plan(sales, 9_900_000);
  assert.equal(d.case, "C_combine");
  assert.match(d.note, /미발행 매출 2건 있음/);
  const forced = await plan(sales, 9_900_000, { forceCreate: true });
  assert.equal(forced.case, "N_missing");
});

test("업로드 판정 — 미발행 매출이 없거나(전부 발행됨) 범위 밖이면 예전처럼 매출 생성, 금액이 같은 매출 1건은 자동 연결", async () => {
  const sales = [sysSale("a", 1_100_000, "2026-11-05")];
  const issued = await plan(sales, 9_900_000, undefined, [{ id: "t1", sale_id: "a", nts_confirm_num: "202611054100000099999999", state: "nts_approved", provider: "popbill", total_krw: 1_100_000, write_date: "2026-11-05", buyer: {}, resolved_at: null, sale: { doc_no: "S-a", deleted_at: null } }]);
  assert.equal(issued.case, "N_missing");
  const old = await plan([sysSale("a", 1_100_000, "2026-07-01")], 9_900_000);
  assert.equal(old.case, "N_missing");
  const exact = await plan(sales, 1_100_000);
  assert.equal(exact.case, "A_link");
});
