"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { applyBuy, classifyPartner, planBuy, type SupplyKind } from "@/lib/hometax/reconcile-buy";
import type { Action } from "@/lib/hometax/reconcile";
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
