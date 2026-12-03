/**
 * 홈택스 엑셀 업로드(화면) — 팝빌에서 내려받은 "홈택스 전자세금계산서 목록" 엑셀을 읽어 미리보기(쓰기 없음)·반영한다.
 * scripts/hometax-excel.ts 와 같은 흐름(parse → planReconcile/planBuy → applyReconcile/applyBuy)이고, 작업 1건으로 기록해 되돌릴 수 있다.
 * 방향(매출/매입)은 행마다 우리 사업자번호로 판정하므로 매입 파일·매출 파일·섞인 파일 모두 같은 입구로 받는다.
 * 호출처: app/[book]/hometax/upload-actions.ts (허용 계정만 — canUploadHometaxExcel).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Book } from "@/lib/book";
import { corpNumForBook } from "./collect";
import { parsePopbillHometaxExcel, type ExcelParseResult } from "./excel";
import { applyReconcile, planReconcile, type Action, type ReconcileReport } from "./reconcile";
import { applyBuy, describeGroup, planBuy, type BuyReport } from "./reconcile-buy";
import type { HometaxMatchStatus } from "./types";
import type { UploadPreview, UploadPreviewRow } from "./upload-shared";

type Planned = { book: Book; parsed: ExcelParseResult; report: ReconcileReport; buy: BuyReport };

/** 책 후보 중 이 파일의 주인(우리 사업자번호가 공급자/받는자인 행이 가장 많은 책)을 고른다. */
async function parseForBooks(sb: SupabaseClient, books: Book[], file: Buffer): Promise<{ book: Book; parsed: ExcelParseResult }> {
  let best: { book: Book; parsed: ExcelParseResult } | null = null;
  let lastErr: Error | null = null;
  for (const book of books) {
    try {
      const corp = await corpNumForBook(sb, book);
      const parsed = await parsePopbillHometaxExcel(file, { book, ourCorpNum: corp });
      if (!best || parsed.rows.length > best.parsed.rows.length) best = { book, parsed };
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
    }
  }
  if (!best) {
    // exceljs 가 xlsx(zip)로 못 여는 파일 — 옛 xls·csv·깨진 파일
    if (lastErr && /central directory|zip file|end of data/i.test(lastErr.message)) {
      throw new Error("엑셀(xlsx) 파일을 열 수 없습니다 — 팝빌에서 내려받은 파일을 다시 저장하지 말고 그대로 올려 주세요.");
    }
    throw lastErr ?? new Error("엑셀을 읽지 못했습니다.");
  }
  if (best.parsed.rows.length === 0) {
    throw new Error(
      best.parsed.skipped.length > 0
        ? "이 파일의 계산서에 우리 사업자번호가 없습니다 — 다른 사업자의 파일이거나 책을 잘못 골랐습니다."
        : "엑셀에 계산서 행이 없습니다.",
    );
  }
  return best;
}

async function plan(sb: SupabaseClient, books: Book[], file: Buffer): Promise<Planned> {
  const { book, parsed } = await parseForBooks(sb, books, file);
  const ntsAll = parsed.rows.map((r) => r.insert.nts_confirm_num);
  const { data: existing, error } = await sb.from("hometax_invoice").select("nts_confirm_num, match_status").in("nts_confirm_num", ntsAll);
  if (error) throw new Error(`수집본 조회 실패: ${error.message}`);
  const existingStatus = new Map<string, HometaxMatchStatus>((existing ?? []).map((e) => [String(e.nts_confirm_num), e.match_status as HometaxMatchStatus]));
  const report = await planReconcile(sb, book, parsed.rows, existingStatus);
  const buy = await planBuy(sb, book, parsed.rows, existingStatus);
  return { book, parsed, report, buy };
}

export function toPreview(p: Planned, fileName: string): UploadPreview {
  const sell = p.parsed.rows.filter((r) => r.insert.direction === "sell").length;
  const buyCount = p.parsed.rows.length - sell;
  const rows: UploadPreviewRow[] = [
    ...p.buy.decisions.map((d) => {
      const g = describeGroup(d);
      return {
        direction: "buy" as const,
        case: d.case,
        write_date: d.write_date,
        party: d.supplierName ?? d.supplierBiz,
        total: d.total,
        item: d.itemSummary ?? "",
        note: g ? `${d.note} · ${g}` : d.note,
        docNo: d.purchaseDocNo ?? "",
      };
    }),
    ...p.report.decisions.map((d) => ({
      direction: "sell" as const,
      case: d.case,
      write_date: d.write_date,
      party: d.partyName ?? d.partyBiz,
      total: d.total,
      item: "",
      note: d.note,
      docNo: d.saleDocNo ?? "",
    })),
  ];
  return {
    book: p.book,
    fileName,
    dateRange: p.parsed.dateRange,
    counts: { sell, buy: buyCount, skipped: p.parsed.skipped.length },
    skipped: p.parsed.skipped.slice(0, 20),
    sellSummary: p.report.summary,
    buySummary: p.buy.summary,
    rows,
    systemOnly:
      sell > 0
        ? p.report.systemOnly.map((s) => ({ doc_no: s.doc_no, ordered_on: s.ordered_on, partner: s.partner_name ?? "", total: Number(s.total_krw) }))
        : [],
  };
}

/** 미리보기 — DB 를 읽기만 한다. */
export async function previewExcelUpload(sb: SupabaseClient, books: Book[], file: Buffer, fileName: string): Promise<UploadPreview> {
  return toPreview(await plan(sb, books, file), fileName);
}

export type UploadApplyResult = { preview: UploadPreview; jobId: string; inserted: number; writes: number };

/** 반영 — 수집본 저장 + 매출 대사 + 매입 연결·생성. 작업(hometax_collection_job) 1건에 쓰기 내역을 남긴다(되돌리기용). */
export async function applyExcelUpload(sb: SupabaseClient, books: Book[], file: Buffer, fileName: string, requestedBy: string): Promise<UploadApplyResult> {
  const p = await plan(sb, books, file);
  const today = new Date().toISOString().slice(0, 10);
  const sellCount = p.parsed.rows.filter((r) => r.insert.direction === "sell").length;
  const { data: job, error } = await sb
    .from("hometax_collection_job")
    .insert({
      book: p.book,
      direction: sellCount > 0 ? "sell" : "buy",
      date_type: "W",
      from_date: p.parsed.dateRange?.from ?? today,
      to_date: p.parsed.dateRange?.to ?? today,
      state: "running",
      source: "excel",
      file_name: fileName.slice(0, 200),
      found: p.parsed.rows.length,
      requested_by: requestedBy,
    })
    .select("id")
    .single();
  if (error || !job) throw new Error(`작업 기록 실패: ${error?.message ?? "알 수 없는 오류"}`);
  const jobId = String(job.id);
  const actions: Action[] = [];
  try {
    actions.push(...(await applyReconcile(sb, p.book, p.parsed.rows, p.report, jobId)));
    actions.push(...(await applyBuy(sb, p.book, p.parsed.rows, p.buy)));
  } catch (e) {
    // 중간까지 쓴 내역도 남긴다 — 실패한 작업도 scripts/hometax-excel.ts --rollback 으로 되돌릴 수 있게.
    await sb
      .from("hometax_collection_job")
      .update({ state: "failed", error: (e as Error).message, details: { actions }, finished_at: new Date().toISOString() })
      .eq("id", jobId);
    throw e;
  }
  const inserted = actions.filter((a) => a.type === "invoice_insert").length;
  await sb
    .from("hometax_collection_job")
    .update({
      state: "done",
      inserted,
      updated: p.parsed.rows.length - inserted,
      details: { actions, summary: { ...p.report.summary, buy: p.buy.summary } },
      finished_at: new Date().toISOString(),
    })
    .eq("id", jobId);
  return { preview: toPreview(p, fileName), jobId, inserted, writes: actions.length };
}
