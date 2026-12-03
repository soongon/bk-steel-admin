"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { applyBuy, classifyPartner, planBuy, type SupplyKind } from "@/lib/hometax/reconcile-buy";
import { applyReconcile, planReconcile, type Action } from "@/lib/hometax/reconcile";
import { linkInvoiceToSales, loadLinkOptions, type LinkOptions } from "@/lib/hometax/link";
import type { Book } from "@/lib/book";
import type { HometaxInvoiceInsert, HometaxMatchStatus } from "@/lib/hometax/types";
import type { ExcelInvoiceRow } from "@/lib/hometax/excel";

export type ClassifyResult = { ok: true; message: string } | { ok: false; error: string };

/**
 * 매입 탭 '분류 대기' 행 — 공급자 종류를 정하고(재고 매입처/비용 업체) 그 수집본을 바로 처리한다(매입 생성 또는 영수증 생성).
 * 같은 공급자의 다른 대기 행은 다음 엑셀 업로드 때 자동 처리된다. 작업(job)으로 기록해 되돌릴 수 있다.
 */
export async function classifyAndProcess(nts: string, kind: SupplyKind): Promise<ClassifyResult> {
  if (kind !== "inventory" && kind !== "expense") return { ok: false, error: "종류가 올바르지 않습니다." };
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "로그인이 필요합니다." };
  const { data: inv, error } = await supabase.from("hometax_invoice").select("*").eq("nts_confirm_num", nts).single();
  if (error || !inv) return { ok: false, error: "수집본을 찾을 수 없습니다." };
  if (inv.direction !== "buy") return { ok: false, error: "매입 계산서만 분류할 수 있습니다." };
  // 아직 처리 안 된 '분류 대기' 행만 — 옛 화면·두 번 누르기로 이미 연결·무시(매입 삭제)된 행을 다시 처리하지 않게.
  if (inv.match_status !== "candidate" || inv.purchase_id || inv.receipt_id || !String(inv.notes ?? "").startsWith("분류 대기")) {
    return { ok: false, error: "이미 처리된 계산서입니다 — 화면을 새로고침하세요." };
  }
  const book = inv.book as "bk" | "sl";
  const { data: job } = await supabase
    .from("hometax_collection_job")
    .insert({ book, direction: "buy", date_type: "W", from_date: inv.write_date, to_date: inv.write_date, state: "running", source: "manual", file_name: `classify ${inv.supplier?.name ?? ""} → ${kind}`, requested_by: user.id })
    .select("id")
    .single();
  // 쓰기 내역은 쓰는 즉시 담긴다 — 도중에 실패해도 그때까지 쓴 것을 작업에 남긴다(scripts/hometax-excel.ts --rollback).
  const actions: Action[] = [];
  try {
    actions.push(await classifyPartner(supabase, inv.supplier?.biz_no || inv.supplier?.name || "", kind));
    const row: ExcelInvoiceRow = { rowNo: 0, insert: inv as unknown as HometaxInvoiceInsert, collectType: null, popbillMatched: null };
    const existing = new Map<string, HometaxMatchStatus>(); // 이 행은 다시 판정한다
    const report = await planBuy(supabase, book, [row], existing);
    await applyBuy(supabase, book, [row], report, undefined, actions);
    if (job) await supabase.from("hometax_collection_job").update({ state: "done", found: 1, updated: 1, details: { actions, summary: report.summary }, finished_at: new Date().toISOString() }).eq("id", job.id);
    for (const b of ["all", book]) for (const p of ["purchases", "receipts"]) revalidatePath(`/${b}/${p}`);
    const d = report.decisions[0];
    return { ok: true, message: d ? d.note : "처리됨" };
  } catch (e) {
    if (job) await supabase.from("hometax_collection_job").update({ state: "failed", error: (e as Error).message, details: { actions }, finished_at: new Date().toISOString() }).eq("id", job.id);
    return { ok: false, error: e instanceof Error ? e.message : "처리 실패" };
  }
}

/**
 * 지운 매입의 공급자 계산서(수집본) 정리 완료 — 공급자 수정세금계산서(−)를 받았거나 대체 매입에 반영했으면 표시한다.
 * close_deleted_purchase_invoice RPC(0095): 그 책 manager 이상, 지운 매입에 연결된 매입 계산서만.
 */
export async function closeDeletedPurchaseInvoice(hometaxInvoiceId: string, note: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = await createClient();
  const { error } = await supabase.rpc("close_deleted_purchase_invoice", {
    p_hometax_invoice_id: hometaxInvoiceId,
    p_note: note.trim().slice(0, 300) || null,
  });
  if (error) {
    return {
      ok: false,
      error: error.message.includes("Could not find the function") ? "정리 기능(마이그레이션 0095)이 DB에 아직 적용되지 않았습니다." : error.message,
    };
  }
  for (const b of ["all", "bk", "sl"]) revalidatePath(`/${b}/purchases`);
  return { ok: true };
}

/**
 * '확인 필요' 수집본 [확인 완료] — 사람이 보고 넘기기로 한 계산서(수정세금계산서·중복 의심 등)를 목록에서 뺀다.
 * 수집본은 국세청 기록 그대로 남고 상태만 '무시'가 된다 — 다음 엑셀 업로드도 이미 처리된 것으로 건너뛴다(planReconcile·planBuy).
 * 매입 '분류 대기'는 [재고 매입]/[비용]으로 처리해야 하므로 받지 않는다. 권한은 RLS(그 책 staff 이상).
 */
export async function confirmHometaxInvoice(id: string, note: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = await createClient();
  const { data: inv, error } = await supabase
    .from("hometax_invoice")
    .select("id, direction, match_status, notes, purchase_id, receipt_id, sale_id")
    .eq("id", id)
    .is("deleted_at", null)
    .maybeSingle();
  if (error || !inv) return { ok: false, error: "수집본을 찾을 수 없습니다." };
  if (!["unmatched", "candidate", "mismatch"].includes(String(inv.match_status))) {
    return { ok: false, error: "이미 처리된 계산서입니다 — 화면을 새로고침하세요." };
  }
  const prevNotes = String(inv.notes ?? "");
  if (inv.direction === "buy" && inv.match_status === "candidate" && prevNotes.startsWith("분류 대기")) {
    return { ok: false, error: "분류 대기 건은 [재고 매입] 또는 [비용]으로 처리해 주세요." };
  }
  const reason = note.trim().slice(0, 300);
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });
  const head = `확인 완료(${today})${reason ? ` — ${reason}` : ""}`;
  const { data: done, error: uErr } = await supabase
    .from("hometax_invoice")
    .update({ match_status: "ignored", ignore_reason: reason || "확인 완료", notes: prevNotes ? `${head} | ${prevNotes}` : head })
    .eq("id", id)
    .in("match_status", ["unmatched", "candidate", "mismatch"])
    .select("id");
  if (uErr) return { ok: false, error: uErr.message };
  if (!done || done.length === 0) return { ok: false, error: "권한이 없거나 이미 처리된 계산서입니다." };
  for (const b of ["all", "bk", "sl"]) for (const p of ["sales", "purchases"]) revalidatePath(`/${b}/${p}`);
  return { ok: true };
}

// ------------------------------------------------------------
// 매출 '확인 필요' — [기존 매출에 연결] / [새 매출로 생성]
// 홈택스에서 직접 발행한 계산서를 시스템 매출로 들여오는 마지막 단계(자동으로 못 짝지은 것). 권한은 RLS(그 책 staff 이상).
// ------------------------------------------------------------

const errorText = (e: unknown) => (e instanceof Error ? e.message : "처리하지 못했습니다.");

/**
 * 사람이 누른 처리 1건을 작업(hometax_collection_job, source manual)으로 남긴다 — 쓰기 내역(actions)이 있어
 * scripts/hometax-excel.ts --rollback 으로 되돌릴 수 있다. 도중에 실패해도 그때까지 쓴 내역을 남긴다.
 */
async function runManualJob<T>(
  job: { book: Book; date: string; label: string; userId: string },
  run: (actions: Action[], jobId: string) => Promise<T>,
): Promise<T> {
  const supabase = await createClient();
  const { data: row, error } = await supabase
    .from("hometax_collection_job")
    .insert({ book: job.book, direction: "sell", date_type: "W", from_date: job.date, to_date: job.date, state: "running", source: "manual", file_name: job.label.slice(0, 200), requested_by: job.userId })
    .select("id")
    .single();
  if (error || !row) throw new Error(`작업 기록 실패: ${error?.message ?? "알 수 없는 오류"}`);
  const jobId = String(row.id);
  const actions: Action[] = [];
  try {
    const result = await run(actions, jobId);
    await supabase.from("hometax_collection_job").update({ state: "done", found: 1, updated: 1, details: { actions }, finished_at: new Date().toISOString() }).eq("id", jobId);
    return result;
  } catch (e) {
    await supabase.from("hometax_collection_job").update({ state: "failed", error: errorText(e), details: { actions }, finished_at: new Date().toISOString() }).eq("id", jobId);
    throw e;
  }
}

function revalidateSales() {
  for (const b of ["all", "bk", "sl"]) for (const p of ["sales", "tax-invoices", "partners", "receivables"]) revalidatePath(`/${b}/${p}`);
}

/** [기존 매출에 연결] 창 — 계산서 요약과 연결할 수 있는 매출(같은 거래처·미발행). 읽기만 한다. */
export async function getSaleLinkOptions(invoiceId: string): Promise<{ ok: true; options: LinkOptions } | { ok: false; error: string }> {
  try {
    return { ok: true, options: await loadLinkOptions(await createClient(), invoiceId) };
  } catch (e) {
    return { ok: false, error: errorText(e) };
  }
}

/** [기존 매출에 연결] — 고른 매출(1건 또는 합산 발행 여러 건)에 계산서를 기록한다. adjust: 금액이 다르면 계산서 금액으로 맞추는 데 동의. */
export async function linkInvoiceToSalesAction(
  invoiceId: string,
  saleIds: string[],
  adjust: boolean,
  reason: string,
): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "로그인이 필요합니다." };
  if (!Array.isArray(saleIds) || saleIds.some((id) => typeof id !== "string")) return { ok: false, error: "매출 선택이 올바르지 않습니다." };
  try {
    const { invoice } = await loadLinkOptions(supabase, invoiceId); // 처리할 수 있는 계산서인지 먼저 확인(작업 기록 전에)
    const r = await runManualJob({ book: invoice.book, date: invoice.write_date, label: `link ${invoice.party} ${invoice.nts} → 매출 ${saleIds.length}건`, userId: user.id }, (actions) =>
      linkInvoiceToSales(supabase, { invoiceId, saleIds, adjust: adjust === true, reason: String(reason ?? "") }, actions),
    );
    revalidateSales();
    return { ok: true, message: `매출 ${r.docNos.join(", ")}에 연결했습니다${r.adjusted ? " (차액은 계산서 금액으로 맞춤)" : ""}` };
  } catch (e) {
    revalidateSales();
    return { ok: false, error: errorText(e) };
  }
}

const INVOICE_INSERT_KEYS = [
  "book", "direction", "nts_confirm_num", "kind", "tax_type", "issue_type", "purpose", "modify_code", "orig_nts_confirm_num", "write_date", "issue_date",
  "send_date", "supplier", "invoicee", "trustee", "supply_amount", "tax_amount", "total_amount", "item_summary", "items", "detail_fetched_at", "raw", "source",
] as const satisfies ReadonlyArray<keyof HometaxInvoiceInsert>;

/**
 * [새 매출로 생성] — 연결할 기존 매출이 없는 계산서(시스템에 등록 안 한 거래)를 매출로 만든다(금액 한 줄 · 품목 미정).
 * 업로드 때의 자동 생성과 같은 경로(planReconcile forceCreate → applyReconcile). 중복 의심·수정분·지운 매출의 계산서는 만들지 않는다.
 */
export async function createSaleForInvoice(invoiceId: string): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "로그인이 필요합니다." };
  try {
    const { invoice } = await loadLinkOptions(supabase, invoiceId);
    const { data: inv, error } = await supabase.from("hometax_invoice").select("*").eq("id", invoiceId).single();
    if (error || !inv) return { ok: false, error: "수집본을 찾을 수 없습니다." };
    const insert = Object.fromEntries(INVOICE_INSERT_KEYS.map((k) => [k, inv[k]])) as unknown as HometaxInvoiceInsert;
    const row: ExcelInvoiceRow = { rowNo: 0, insert, collectType: null, popbillMatched: null };
    const report = await planReconcile(supabase, invoice.book, [row], new Map<string, HometaxMatchStatus>(), { forceCreate: true });
    const d = report.decisions[0];
    if (!d || (d.case !== "N_missing" && d.case !== "A_link")) {
      return { ok: false, error: `새 매출로 만들 수 없는 계산서입니다 — ${d?.note ?? "판정 실패"}` };
    }
    await runManualJob({ book: invoice.book, date: invoice.write_date, label: `create-sale ${invoice.party} ${invoice.nts}`, userId: user.id }, (actions, jobId) =>
      applyReconcile(supabase, invoice.book, [row], report, jobId, undefined, actions),
    );
    revalidateSales();
    return { ok: true, message: d.case === "A_link" ? `금액이 같은 매출 ${d.saleDocNo}이 있어 그 매출에 연결했습니다` : "매출을 만들었습니다 — 품목·현장은 매출 수정에서 채워 주세요" };
  } catch (e) {
    revalidateSales();
    return { ok: false, error: errorText(e) };
  }
}
