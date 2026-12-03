/**
 * 홈택스 엑셀 업로드(화면) — 팝빌에서 내려받은 "홈택스 전자세금계산서 목록" 엑셀을 읽어 미리보기(쓰기 없음)·반영한다.
 * scripts/hometax-excel.ts 와 같은 흐름(parse → planReconcile/planBuy → applyReconcile/applyBuy)이고, 작업 1건으로 기록해 되돌릴 수 있다.
 * 방향(매출/매입)은 행마다 우리 사업자번호로 판정하므로 매입 파일·매출 파일·섞인 파일 모두 같은 입구로 받는다.
 * 호출처: components/hometax/upload-actions.ts (허용 계정만 — canUploadHometaxExcel).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Book } from "@/lib/book";
import { corpNumForBook } from "./corp-num";
import { parsePopbillHometaxExcel, type ExcelParseResult } from "./excel";
import { applyReconcile, planReconcile, rollbackActions, type Action, type ReconcileReport } from "./reconcile";
import { applyBuy, describeGroup, planBuy, type BuyReport } from "./reconcile-buy";
import type { HometaxDirection, HometaxMatchStatus } from "./types";
import { isStalledJob, jobDirection, type UploadPreview, type UploadPreviewRow } from "./upload-shared";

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

/** 올린 화면(매출/매입)과 파일 방향이 다르면 막는다 — 그 방향 행이 하나도 없을 때만(섞인 파일은 통과). */
export function assertDirection(parsed: ExcelParseResult, expect?: HometaxDirection): void {
  if (!expect) return;
  if (parsed.rows.some((r) => r.insert.direction === expect)) return;
  throw new Error(
    expect === "sell"
      ? "이 파일에는 매출 계산서가 없습니다(매입 파일) — 매입 화면에서 올려 주세요."
      : "이 파일에는 매입 계산서가 없습니다(매출 파일) — 매출 화면에서 올려 주세요.",
  );
}

async function plan(sb: SupabaseClient, books: Book[], file: Buffer, expect?: HometaxDirection): Promise<Planned> {
  const { book, parsed } = await parseForBooks(sb, books, file);
  assertDirection(parsed, expect);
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
export async function previewExcelUpload(sb: SupabaseClient, books: Book[], file: Buffer, fileName: string, expect?: HometaxDirection): Promise<UploadPreview> {
  return toPreview(await plan(sb, books, file, expect), fileName);
}

const CHECKPOINT_MS = 3000;

export type UploadApplyResult = { preview: UploadPreview; jobId: string; inserted: number; writes: number };

/** 반영 — 수집본 저장 + 매출 대사 + 매입 연결·생성. 작업(hometax_collection_job) 1건에 쓰기 내역을 남긴다(되돌리기용). */
export async function applyExcelUpload(
  sb: SupabaseClient,
  books: Book[],
  file: Buffer,
  fileName: string,
  requestedBy: string,
  expect?: HometaxDirection,
): Promise<UploadApplyResult> {
  const p = await plan(sb, books, file, expect);
  const today = new Date().toISOString().slice(0, 10);
  const { data: job, error } = await sb
    .from("hometax_collection_job")
    .insert({
      book: p.book,
      direction: jobDirection(p.parsed.rows, expect),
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
  // 쓰기 내역은 쓰는 즉시 이 배열에 담긴다(applyReconcile·applyBuy 가 이어 담는다) — 도중에 실패해도 그때까지 쓴 것이 남는다.
  const actions: Action[] = [];
  // 서버가 끊겨도(시간 초과 등) 되돌릴 수 있게, 진행 중에도 몇 초마다 쓰기 내역을 작업에 저장해 둔다.
  // 끊긴 작업은 '진행'으로 남고 HOMETAX_JOB_STALE_MS 뒤부터 되돌릴 수 있다(마지막 몇 초의 쓰기는 기록에 없을 수 있다).
  let saved = 0;
  let saving: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => {
    if (actions.length === saved) return;
    saved = actions.length;
    saving = saving.then(() => sb.from("hometax_collection_job").update({ details: { actions: [...actions] } }).eq("id", jobId).eq("state", "running"));
  }, CHECKPOINT_MS);
  const stopCheckpoint = async () => {
    clearInterval(timer);
    await saving.catch(() => undefined); // 늦게 끝난 중간 저장이 최종 기록을 덮지 않게 기다린다
  };
  try {
    await applyReconcile(sb, p.book, p.parsed.rows, p.report, jobId, undefined, actions);
    await applyBuy(sb, p.book, p.parsed.rows, p.buy, undefined, actions);
  } catch (e) {
    await stopCheckpoint();
    // 중간까지 쓴 내역을 남긴다 — 실패한 작업도 [되돌리기]·scripts/hometax-excel.ts --rollback 으로 되돌릴 수 있게.
    await sb
      .from("hometax_collection_job")
      .update({ state: "failed", error: (e as Error).message, details: { actions }, finished_at: new Date().toISOString() })
      .eq("id", jobId);
    throw e;
  }
  await stopCheckpoint();
  const inserted = actions.filter((a) => a.type === "invoice_insert").length;
  const { error: doneErr } = await sb
    .from("hometax_collection_job")
    .update({
      state: "done",
      inserted,
      updated: p.parsed.rows.length - inserted,
      details: { actions, summary: { ...p.report.summary, buy: p.buy.summary } },
      finished_at: new Date().toISOString(),
    })
    .eq("id", jobId);
  // 반영은 끝났는데 기록만 못 남긴 경우 — 작업이 '진행'으로 남아 되돌리기가 늦어지므로 알린다.
  if (doneErr) throw new Error(`반영은 끝났지만 작업 기록을 마무리하지 못했습니다: ${doneErr.message}`);
  return { preview: toPreview(p, fileName), jobId, inserted, writes: actions.length };
}

export type UploadRollbackResult = { fileName: string | null; writes: number; kept: string[] };

/**
 * 엑셀 작업 되돌리기 — 그 작업이 쓴 것(수집본·매입·영수증·매출·발행 기록·메모·거래처)을 역순으로 되돌린다(scripts/hometax-excel.ts --rollback 과 같음).
 * 삭제가 들어가므로 서비스 롤 클라이언트로 불러야 한다(로그인 사용자 권한으로는 수집본·발행 기록 삭제가 RLS 에 조용히 막힌다).
 * 그 뒤 결제가 붙었거나 지운 거래에 연결된 것은 남기고 kept 로 알린다.
 */
export async function rollbackUploadJob(adminSb: SupabaseClient, jobId: string): Promise<UploadRollbackResult> {
  const { data: job, error } = await adminSb.from("hometax_collection_job").select("id, state, source, details, file_name, requested_at").eq("id", jobId).maybeSingle();
  if (error || !job) throw new Error(`작업을 찾을 수 없습니다${error ? `: ${error.message}` : ""}`);
  if (job.source !== "excel") throw new Error("엑셀 업로드 작업만 되돌릴 수 있습니다.");
  if (job.state === "rolled_back") throw new Error("이미 되돌린 작업입니다.");
  // 끊긴 작업('진행'으로 오래 남은 것)은 중간 저장된 쓰기 내역으로 되돌린다.
  const stalled = isStalledJob({ state: String(job.state), requested_at: job.requested_at as string | null });
  if (job.state !== "done" && job.state !== "failed" && !stalled) throw new Error("아직 진행 중인 작업입니다 — 잠시 뒤 다시 해 주세요.");
  const actions = ((job.details as { actions?: Action[] } | null)?.actions ?? []) as Action[];
  const logs: string[] = [];
  await rollbackActions(adminSb, actions, (m) => logs.push(m));
  const { error: uErr } = await adminSb
    .from("hometax_collection_job")
    .update({ state: "rolled_back", rolled_back_at: new Date().toISOString() })
    .eq("id", jobId);
  if (uErr) throw new Error(`되돌렸지만 작업 상태를 바꾸지 못했습니다: ${uErr.message}`);
  return { fileName: (job.file_name as string | null) ?? null, writes: actions.length, kept: logs.filter((l) => l.includes("남김")) };
}
