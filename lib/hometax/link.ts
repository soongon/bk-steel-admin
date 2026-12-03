/**
 * 홈택스 직접 발행 계산서(수집본)를 기존 매출에 연결 — '확인 필요' 줄의 [기존 매출에 연결].
 *   · 매출 1건: 발행 기록을 붙이고, 금액이 다르면 계산서 금액으로 맞춘다(alignSaleToInvoice — 조정 라인 1줄).
 *   · 매출 여러 건(합산 발행): 계산서 한 장을 매출마다 나눠 기록한다. 발행 기록은 매출당 1건(uq_tax_invoice_sale_active)이고
 *     같은 승인번호는 한 기록에만 둘 수 있어(uq_tax_invoice_nts_active), 승인번호는 대표 매출 기록에만 두고 나머지는
 *     관리번호 뒤에 -2, -3 … 을 붙인 '몫' 기록으로 남긴다. 몫 금액을 합치면 계산서 금액이라 부가세 합계는 한 번만 잡힌다.
 *     고른 매출 합계와 계산서가 다르면 차액은 대표 매출에 조정 라인으로 넣는다(한도 linkTolerance).
 * 모든 쓰기는 actions 에 담겨 작업(hometax_collection_job)에 남는다 — scripts/hometax-excel.ts --rollback 으로 되돌린다.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Book } from "@/lib/book";
import { normalizeNts } from "./normalize";
import { findExactSubset, planSplit, type LinkSale, type SplitPlan } from "./combine";
import { alignPaymentToTotal, alignSaleToInvoice, bizKey, isDocSale, nameKey, type Action } from "./reconcile";

const PENDING = ["unmatched", "candidate", "mismatch"];
const won = (n: number) => Math.round(n).toLocaleString("ko-KR");
const signed = (n: number) => `${n >= 0 ? "+" : ""}${won(n)}`;
const pad = (d: string, days: number) => new Date(new Date(d).getTime() + days * 86_400_000).toISOString().slice(0, 10);

export type LinkCandidate = LinkSale & { site_name: string | null; status: string };

export type LinkOptions = {
  invoice: { id: string; book: Book; nts: string; write_date: string; party: string; supply: number; vat: number; total: number; item_summary: string | null };
  candidates: LinkCandidate[];
  /** 합계가 계산서와 딱 맞는 묶음이 하나뿐이면 그 매출들(미리 체크). */
  suggested: string[];
};

type InvoiceRow = Record<string, unknown> & {
  id: string;
  book: Book;
  direction: string;
  nts_confirm_num: string;
  write_date: string;
  match_status: string;
  sale_id: string | null;
  tax_invoice_id: string | null;
  modify_code: number | null;
  supply_amount: number;
  tax_amount: number;
  total_amount: number;
  item_summary: string | null;
  notes: string | null;
  purpose: string | null;
  items: unknown;
  raw: unknown;
  supplier: { biz_no?: string | null; name?: string | null; ceo?: string | null; email?: string | null } | null;
  invoicee: { biz_no?: string | null; name?: string | null; ceo?: string | null; email?: string | null } | null;
};

/** 연결할 수 있는 수집본인지 — 아니면 이유를 던진다. */
async function loadInvoice(sb: SupabaseClient, invoiceId: string): Promise<InvoiceRow> {
  const { data, error } = await sb.from("hometax_invoice").select("*").eq("id", invoiceId).is("deleted_at", null).maybeSingle();
  if (error || !data) throw new Error("수집본을 찾을 수 없습니다.");
  const inv = data as InvoiceRow;
  if (inv.direction !== "sell") throw new Error("매출 계산서만 매출에 연결할 수 있습니다.");
  if (!PENDING.includes(String(inv.match_status)) || inv.sale_id || inv.tax_invoice_id) {
    throw new Error("이미 처리됐거나 다른 매출에 연결된 계산서입니다 — 화면을 새로고침하세요.");
  }
  if ((inv.modify_code ?? 0) !== 0 || Number(inv.total_amount) <= 0) {
    throw new Error("수정세금계산서(−)는 매출에 연결하지 않습니다 — 내용을 확인한 뒤 [확인 완료]로 정리하세요.");
  }
  return inv;
}

/** 그 계산서의 거래처(사업자번호 → 이름)의 미발행 자료 매출 — 작성일 180일 전 ~ 31일 뒤. */
async function loadCandidates(sb: SupabaseClient, inv: InvoiceRow): Promise<LinkCandidate[]> {
  const { data: partners, error: pErr } = await sb.from("partner").select("id, name, business_no").is("deleted_at", null);
  if (pErr) throw new Error(`거래처 조회 실패: ${pErr.message}`);
  const biz = bizKey(inv.invoicee?.biz_no);
  const name = nameKey(inv.invoicee?.name);
  const partnerIds = (partners ?? [])
    .filter((p) => (biz && bizKey(p.business_no) === biz) || (name && nameKey(p.name) === name))
    .map((p) => String(p.id));
  if (partnerIds.length === 0) return [];
  const { data: sales, error: sErr } = await sb
    .from("sale")
    .select("id, doc_no, ordered_on, subtotal_krw, vat_krw, total_krw, settled_on, status, is_documented, tax_doc_type, site_name, site:site(name)")
    .eq("book", inv.book)
    .in("partner_id", partnerIds)
    .is("deleted_at", null)
    .neq("status", "cancelled")
    .gte("ordered_on", pad(inv.write_date, -180))
    .lte("ordered_on", pad(inv.write_date, 31))
    .order("ordered_on", { ascending: false })
    .order("doc_no", { ascending: false });
  if (sErr) throw new Error(`매출 조회 실패: ${sErr.message}`);
  const docSales = (sales ?? []).filter((s) => isDocSale({ is_documented: Boolean(s.is_documented), tax_doc_type: String(s.tax_doc_type) }));
  if (docSales.length === 0) return [];
  const { data: issued, error: tErr } = await sb
    .from("tax_invoice")
    .select("sale_id")
    .in("sale_id", docSales.map((s) => String(s.id)))
    .is("deleted_at", null)
    .neq("state", "cancelled");
  if (tErr) throw new Error(`발행 기록 조회 실패: ${tErr.message}`);
  const hasInvoice = new Set((issued ?? []).map((t) => String(t.sale_id)));
  return docSales
    .filter((s) => !hasInvoice.has(String(s.id)))
    .map((s) => ({
      id: String(s.id),
      doc_no: String(s.doc_no),
      ordered_on: String(s.ordered_on),
      subtotal_krw: Number(s.subtotal_krw ?? 0),
      vat_krw: Number(s.vat_krw ?? 0),
      total_krw: Number(s.total_krw ?? 0),
      settled: !!s.settled_on,
      status: String(s.status),
      site_name: ((s.site as { name?: string } | null)?.name ?? (s.site_name as string | null)) || null,
    }));
}

/** [기존 매출에 연결] 창에 보여 줄 것 — 계산서 요약·후보 매출·미리 고를 묶음. 읽기만 한다. */
export async function loadLinkOptions(sb: SupabaseClient, invoiceId: string): Promise<LinkOptions> {
  const inv = await loadInvoice(sb, invoiceId);
  const candidates = await loadCandidates(sb, inv);
  const total = Number(inv.total_amount);
  return {
    invoice: {
      id: inv.id,
      book: inv.book,
      nts: inv.nts_confirm_num,
      write_date: inv.write_date,
      party: inv.invoicee?.name ?? inv.invoicee?.biz_no ?? "",
      supply: Number(inv.supply_amount),
      vat: Number(inv.tax_amount),
      total,
      item_summary: inv.item_summary,
    },
    candidates,
    suggested: findExactSubset(candidates.map((c) => ({ id: c.id, total: c.total_krw })), total) ?? [],
  };
}

export type LinkResult = { docNos: string[]; adjusted: boolean; plan: SplitPlan };

/**
 * 계산서를 고른 매출에 연결한다. adjust: 금액이 다를 때 계산서 금액으로 맞추는 데 동의했는지(아니면 멈춘다).
 * 쓰기 전에 전부 검사한다 — 후보가 아닌 매출·한도 밖 차액·같은 승인번호의 다른 기록이 있으면 아무것도 쓰지 않는다.
 */
export async function linkInvoiceToSales(
  sb: SupabaseClient,
  input: { invoiceId: string; saleIds: string[]; adjust: boolean; reason?: string },
  actions: Action[] = [],
  log: (m: string) => void = () => {},
): Promise<LinkResult> {
  const ids = [...new Set(input.saleIds)];
  if (ids.length === 0) throw new Error("연결할 매출을 골라 주세요.");
  if (ids.length > 30) throw new Error("한 번에 30건까지만 연결할 수 있습니다.");
  const inv = await loadInvoice(sb, input.invoiceId);
  const candidates = await loadCandidates(sb, inv);
  const byId = new Map(candidates.map((c) => [c.id, c]));
  const sales = ids.map((id) => byId.get(id));
  if (sales.some((s) => !s)) throw new Error("고른 매출 중 연결할 수 없는 것이 있습니다(이미 발행됐거나 다른 거래처) — 창을 다시 열어 주세요.");
  const picked = sales as LinkCandidate[];

  const invAmt = { supply: Number(inv.supply_amount), vat: Number(inv.tax_amount), total: Number(inv.total_amount) };
  if (invAmt.total !== invAmt.supply + invAmt.vat) throw new Error("계산서의 합계가 공급가액+세액과 달라 자동으로 연결할 수 없습니다.");
  const plan = planSplit(invAmt, picked)!;
  if (!plan.withinTolerance) {
    throw new Error(`고른 매출 합계와 계산서 금액의 차이(${signed(plan.diff.total)}원)가 너무 큽니다 — 매출을 더 고르거나 매출 금액을 먼저 고쳐 주세요.`);
  }
  if (plan.needsAdjust && !input.adjust) throw new Error("금액이 계산서와 다릅니다 — '계산서 금액으로 맞춤'에 체크한 뒤 연결하세요.");
  const reason = (input.reason ?? "").trim().slice(0, 300);
  const nts = inv.nts_confirm_num;

  if (picked.length === 1) {
    // 한 건 — 기존 금액 맞춤 경로(같으면 발행 기록만, 다르면 조정 라인 + 수금완료면 입금 기록까지).
    await alignSaleToInvoice(sb, { saleId: picked[0].id, nts, reason: reason || undefined }, log, actions);
    return { docNos: [picked[0].doc_no], adjusted: plan.needsAdjust, plan };
  }

  // 같은 승인번호(또는 이 계산서의 몫)가 이미 다른 매출에 기록돼 있으면 멈춘다 — 부가세 합계 이중 방지.
  const { data: bookInvoices, error: bErr } = await sb.from("tax_invoice").select("sale_id, state, mgt_key, nts_confirm_num").eq("book", inv.book).is("deleted_at", null);
  if (bErr) throw new Error(`발행 기록 조회 실패: ${bErr.message}`);
  const ntsKey = normalizeNts(nts);
  const mgtBase = `hometax-${nts}`;
  const elsewhere = (bookInvoices ?? []).find(
    (t) => (t.state !== "cancelled" && !!t.nts_confirm_num && normalizeNts(t.nts_confirm_num) === ntsKey) || t.mgt_key === mgtBase || String(t.mgt_key).startsWith(`${mgtBase}-`),
  );
  if (elsewhere) throw new Error(`같은 승인번호의 발행 기록이 이미 있습니다(${elsewhere.mgt_key}) — 먼저 그 기록을 정리하세요.`);

  const primary = picked.find((s) => s.id === plan.primaryId)!;
  const partOf = new Map(plan.parts.map((p) => [p.saleId, p]));
  const docList = picked.map((s) => s.doc_no).join(", ");

  // 1) 차액 — 대표 매출에 조정 라인(0086). 수금완료 매출이면 입금 기록도 맞춘다(금액 맞춤과 같은 결정).
  let paymentNote = "";
  if (plan.needsAdjust) {
    const part = partOf.get(primary.id)!;
    const { data: lineId, error } = await sb.rpc("adjust_sale_to_invoice", {
      p_sale_id: primary.id,
      p_supply_krw: part.supply,
      p_vat_krw: part.vat,
      p_total_krw: part.total,
      p_label: `계산서 금액 맞춤(승인 …${nts.slice(-6)})`,
    });
    if (error) throw new Error(`매출 금액 수정 실패(${primary.doc_no}): ${error.message}`);
    actions.push({ type: "sale_aligned", sale_id: primary.id, line_id: String(lineId), prev: { subtotal_krw: primary.subtotal_krw, vat_krw: primary.vat_krw, total_krw: primary.total_krw } });
    log(`매출 ${primary.doc_no}: ${won(primary.total_krw)} → ${won(part.total)} (${signed(plan.diff.total)})`);
    if (primary.settled) {
      const pay = await alignPaymentToTotal(sb, primary.id, part.total, log);
      if (pay?.skipped) paymentNote = ` · 입금 기록(${won(pay.prevReceived)})은 여러 건이라 자동으로 못 맞춤 — 확인 필요`;
      else if (pay && pay.diff !== 0) {
        actions.push(...pay.actions);
        paymentNote = ` · 입금 기록도 맞춤(${won(pay.prevReceived)} → ${won(part.total)}, 통장 잔액 확인)`;
      }
    }
  }

  // 2) 매출마다 발행 기록(몫) + 메모. 대표 매출부터 — 승인번호·수집본 연결은 대표 기록에.
  const ordered = [primary, ...picked.filter((s) => s.id !== primary.id)];
  let primaryTaxInvoiceId = "";
  for (let i = 0; i < ordered.length; i++) {
    const s = ordered[i];
    const part = partOf.get(s.id)!;
    const isPrimary = i === 0;
    const { data: before } = await sb.from("sale").select("tax_invoice_issued_on, tax_doc_no").eq("id", s.id).single();
    const { data: tiId, error } = await sb.rpc("record_sale_tax_invoice", {
      p_sale_id: s.id,
      p_invoice: {
        provider: "hometax",
        mgt_key: isPrimary ? mgtBase : `${mgtBase}-${i + 1}`,
        nts_confirm_num: isPrimary ? nts : "",
        state: "nts_approved",
        purpose: inv.purpose === "영수" ? "receipt" : "charge",
        write_date: inv.write_date,
        supplier: { corpNum: inv.supplier?.biz_no, name: inv.supplier?.name, ceoName: inv.supplier?.ceo, email: inv.supplier?.email },
        buyer: { corpNum: inv.invoicee?.biz_no, name: inv.invoicee?.name, ceoName: inv.invoicee?.ceo, email: inv.invoicee?.email },
        lines: isPrimary ? (inv.items ?? []) : [],
        supply_krw: part.supply,
        vat_krw: part.vat,
        total_krw: part.total,
        item_summary: inv.item_summary,
        remark: `홈택스 합산 발행(승인 ${nts}, 합계 ${won(invAmt.total)}원) — 매출 ${ordered.length}건 중 ${i + 1}번째 몫${isPrimary ? "(대표)" : ""}`,
        asp_response: isPrimary ? inv.raw : null,
      },
    });
    if (error) throw new Error(`발행 기록 생성 실패(${s.doc_no}): ${error.message}`);
    if (isPrimary) primaryTaxInvoiceId = String(tiId);
    actions.push({
      type: "tax_invoice_created",
      tax_invoice_id: String(tiId),
      sale_id: s.id,
      prev_sale: { tax_invoice_issued_on: (before?.tax_invoice_issued_on as string | null) ?? null, tax_doc_no: (before?.tax_doc_no as string | null) ?? null },
    });
    const body =
      `[홈택스 대조] 합산 발행 계산서에 연결 — 승인번호 ${nts}, 작성일 ${inv.write_date}, 계산서 합계 ${won(invAmt.total)}원 · 함께 묶인 매출 ${ordered.length}건: ${docList} · 이 매출 몫 ${won(part.total)}원` +
      (isPrimary && plan.needsAdjust ? ` · 차액 ${signed(plan.diff.total)}원(공급가액 ${signed(plan.diff.supply)}, 세액 ${signed(plan.diff.vat)})을 이 매출에 조정 라인으로 맞춤${paymentNote}` : "") +
      (reason ? ` · 사유: ${reason}` : "");
    const { data: memo } = await sb.from("sale_memo").insert({ sale_id: s.id, body }).select("id").single();
    if (memo) actions.push({ type: "memo_created", memo_id: String(memo.id), sale_id: s.id });
  }

  // 3) 수집본 상태 — 대표 매출·대표 발행 기록에 연결.
  const prevState = { match_status: String(inv.match_status), sale_id: inv.sale_id ?? null, tax_invoice_id: inv.tax_invoice_id ?? null, notes: inv.notes ?? null };
  const { error: uErr } = await sb
    .from("hometax_invoice")
    .update({
      match_status: "linked",
      sale_id: primary.id,
      tax_invoice_id: primaryTaxInvoiceId,
      matched_at: new Date().toISOString(),
      notes: `합산 발행: 매출 ${ordered.length}건(${docList})에 연결${plan.needsAdjust ? ` · 차액 ${signed(plan.diff.total)}원은 ${primary.doc_no}에 맞춤` : ""}`,
    })
    .eq("id", inv.id);
  if (uErr) throw new Error(`수집본 상태 갱신 실패: ${uErr.message}`);
  actions.push({ type: "invoice_status", nts, prev: prevState });
  log(`합산 연결: ${nts} → ${docList}`);
  return { docNos: ordered.map((s) => s.doc_no), adjusted: plan.needsAdjust, plan };
}
