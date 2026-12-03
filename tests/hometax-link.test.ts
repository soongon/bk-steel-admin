/**
 * [기존 매출에 연결](linkInvoiceToSales) — 합산 발행 계산서를 매출 여러 건에 나눠 기록하는 순서·금액·가드.
 * 가짜 Supabase: 테이블별 준비한 행을 돌려주고, 쓰기(rpc·insert·update)는 기록만 한다.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { linkInvoiceToSales, loadLinkOptions } from "../lib/hometax/link";
import type { Action } from "../lib/hometax/reconcile";

const NTS = "202611304100000012345678";
const INVOICE = {
  id: "inv1", book: "sl", direction: "sell", nts_confirm_num: NTS, write_date: "2026-11-30", match_status: "candidate", sale_id: null, tax_invoice_id: null,
  modify_code: null, supply_amount: 3_000_000, tax_amount: 300_000, total_amount: 3_300_000, item_summary: "철근", notes: "합산 발행 의심", purpose: "청구", items: [], raw: {},
  supplier: { biz_no: "1112233333", name: "우리" }, invoicee: { biz_no: "1234567890", name: "대한건설" }, deleted_at: null,
};
const PARTNERS = [{ id: "p1", name: "대한건설", business_no: "123-45-67890" }, { id: "p2", name: "다른상사", business_no: "9998877777" }];
const sale = (id: string, total: number, ordered_on: string, over: Record<string, unknown> = {}) => ({
  id, doc_no: `S-${id}`, ordered_on, subtotal_krw: Math.round(total / 1.1), vat_krw: total - Math.round(total / 1.1), total_krw: total, settled_on: null,
  status: "delivered", is_documented: true, tax_doc_type: "tax_invoice_electronic", site_name: "현장", site: null, tax_invoice_issued_on: null, tax_doc_no: null, ...over,
});

function fakeSb(tables: Record<string, unknown[]>) {
  const rpcs: Array<{ name: string; args: Record<string, unknown> }> = [];
  const writes: Array<{ table: string; op: string; value: Record<string, unknown> }> = [];
  let seq = 0;
  const from = (table: string) => {
    let rows = tables[table] ?? [];
    const b: Record<string, unknown> = {};
    const self = () => b;
    for (const m of ["select", "neq", "is", "gte", "lte", "not", "order", "limit"]) b[m] = self;
    b.eq = (col: string, v: unknown) => {
      if (col === "id") rows = rows.filter((r) => (r as { id: string }).id === v);
      return b;
    };
    b.in = (col: string, v: unknown[]) => {
      if (col === "sale_id") rows = rows.filter((r) => v.includes((r as { sale_id: string }).sale_id));
      return b;
    };
    b.insert = (value: Record<string, unknown>) => {
      writes.push({ table, op: "insert", value });
      rows = [{ id: `${table}-${++seq}` }];
      return b;
    };
    b.update = (value: Record<string, unknown>) => {
      writes.push({ table, op: "update", value });
      return b;
    };
    b.single = async () => ({ data: rows[0] ?? null, error: null });
    b.maybeSingle = b.single;
    b.then = (ok: (v: { data: unknown[]; error: null }) => unknown) => Promise.resolve({ data: rows, error: null }).then(ok);
    return b;
  };
  const rpc = async (name: string, args: Record<string, unknown>) => {
    rpcs.push({ name, args });
    return { data: `${name}-${++seq}`, error: null };
  };
  return { sb: { from, rpc } as unknown as SupabaseClient, rpcs, writes };
}
const base = (sales: unknown[], over: Record<string, unknown> = {}, taxInvoices: unknown[] = []) =>
  fakeSb({ hometax_invoice: [{ ...INVOICE, ...over }], partner: PARTNERS, sale: sales, tax_invoice: taxInvoices });

test("연결 창 — 같은 거래처의 미발행 매출만 후보, 합계가 맞는 묶음은 미리 고른다", async () => {
  const f = base(
    [sale("a", 1_100_000, "2026-11-05"), sale("b", 2_200_000, "2026-11-18"), sale("c", 770_000, "2026-11-20"), sale("x", 5_500_000, "2026-11-21", { is_documented: false })],
    {},
    [{ sale_id: "c", state: "nts_approved" }],
  );
  const o = await loadLinkOptions(f.sb, "inv1");
  assert.deepEqual(o.candidates.map((c) => c.id), ["a", "b"], "발행된 매출(c)·무자료 매출(x)은 빠진다");
  assert.deepEqual([...o.suggested].sort(), ["a", "b"]);
  assert.equal(o.invoice.total, 3_300_000);
});

test("합산 연결 — 매출마다 몫을 기록하고, 승인번호·수집본 연결은 대표 매출에만", async () => {
  const f = base([sale("a", 1_100_000, "2026-11-05"), sale("b", 2_200_000, "2026-11-18")]);
  const actions: Action[] = [];
  const r = await linkInvoiceToSales(f.sb, { invoiceId: "inv1", saleIds: ["a", "b"], adjust: false }, actions);
  assert.deepEqual(r.docNos, ["S-b", "S-a"], "가장 최근 매출이 대표");
  assert.equal(r.adjusted, false);
  assert.deepEqual(f.rpcs.map((c) => c.name), ["record_sale_tax_invoice", "record_sale_tax_invoice"]);
  const inv = f.rpcs.map((c) => c.args.p_invoice as Record<string, unknown>);
  assert.deepEqual(inv.map((i) => i.mgt_key), [`hometax-${NTS}`, `hometax-${NTS}-2`]);
  assert.deepEqual(inv.map((i) => i.nts_confirm_num), [NTS, ""], "같은 승인번호를 두 기록에 두지 않는다");
  assert.equal(inv.reduce((n, i) => n + Number(i.total_krw), 0), 3_300_000, "몫을 합치면 계산서 금액");
  assert.equal(inv.reduce((n, i) => n + Number(i.supply_krw), 0), 3_000_000);
  assert.deepEqual(f.rpcs.map((c) => c.args.p_sale_id), ["b", "a"]);
  const upd = f.writes.find((w) => w.table === "hometax_invoice" && w.op === "update")!.value;
  assert.equal(upd.match_status, "linked");
  assert.equal(upd.sale_id, "b");
  assert.equal(f.writes.filter((w) => w.table === "sale_memo").length, 2, "매출마다 메모");
  assert.deepEqual(actions.map((a) => a.type), ["tax_invoice_created", "memo_created", "tax_invoice_created", "memo_created", "invoice_status"]);
});

test("합산 연결 — 차액은 동의했을 때만, 대표 매출에 조정 라인으로", async () => {
  const sales = [sale("a", 1_100_000, "2026-11-05"), sale("b", 2_189_000, "2026-11-18")]; // 합계 3,289,000 — 계산서보다 11,000 적다
  const refused = base(sales);
  await assert.rejects(linkInvoiceToSales(refused.sb, { invoiceId: "inv1", saleIds: ["a", "b"], adjust: false }), /계산서 금액으로 맞춤/);
  assert.equal(refused.rpcs.length + refused.writes.length, 0, "동의 없으면 아무것도 쓰지 않는다");

  const f = base(sales);
  const actions: Action[] = [];
  const r = await linkInvoiceToSales(f.sb, { invoiceId: "inv1", saleIds: ["a", "b"], adjust: true, reason: "11월 합산" }, actions);
  assert.equal(r.adjusted, true);
  assert.equal(f.rpcs[0].name, "adjust_sale_to_invoice");
  assert.equal(f.rpcs[0].args.p_sale_id, "b");
  assert.equal(f.rpcs[0].args.p_total_krw, 2_200_000);
  assert.equal(Number(f.rpcs[0].args.p_supply_krw) + Number(f.rpcs[0].args.p_vat_krw), 2_200_000);
  assert.equal(actions[0].type, "sale_aligned");
  const inv = f.rpcs.slice(1).map((c) => c.args.p_invoice as Record<string, unknown>);
  assert.equal(inv.reduce((n, i) => n + Number(i.total_krw), 0), 3_300_000);
});

test("연결 가드 — 후보가 아닌 매출·한도 밖 차액·이미 처리된 계산서·수정분·같은 승인번호 기록은 쓰기 전에 막는다", async () => {
  const sales = [sale("a", 1_100_000, "2026-11-05"), sale("b", 2_200_000, "2026-11-18")];
  const cases: Array<[ReturnType<typeof base>, string[], RegExp]> = [
    [base(sales), ["a", "zzz"], /연결할 수 없는 것/],
    [base(sales), [], /골라 주세요/],
    [base([sale("a", 1_100_000, "2026-11-05"), sale("b", 1_000_000, "2026-11-18")]), ["a", "b"], /차이.*너무 큽니다/],
    [base(sales, { match_status: "linked" }), ["a", "b"], /이미 처리/],
    [base(sales, { sale_id: "other" }), ["a", "b"], /이미 처리/],
    [base(sales, { modify_code: 1 }), ["a", "b"], /수정세금계산서/],
    [base(sales, { total_amount: -3_300_000 }), ["a", "b"], /수정세금계산서/],
    [base(sales, { direction: "buy" }), ["a", "b"], /매출 계산서만/],
    [base(sales, {}, [{ sale_id: "other", state: "nts_approved", mgt_key: `hometax-${NTS}`, nts_confirm_num: NTS }]), ["a", "b"], /같은 승인번호/],
  ];
  for (const [f, ids, re] of cases) {
    await assert.rejects(linkInvoiceToSales(f.sb, { invoiceId: "inv1", saleIds: ids, adjust: true }), re);
    assert.equal(f.rpcs.length + f.writes.length, 0, `막힌 경우엔 쓰지 않는다: ${re}`);
  }
});
