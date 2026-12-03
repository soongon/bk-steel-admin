import { createClient } from "@/lib/supabase/server";
import { type Book, type BookView, BOOK_LABEL } from "@/lib/book";
import { fmtKrw, fmtKstDateTime } from "@/lib/format";
import { looksLikeInventory } from "@/lib/hometax/reconcile-buy";
import { HOMETAX_MATCH_STATUS_LABEL, type HometaxDirection, type HometaxInvoiceRow, type HometaxJobRow } from "@/lib/hometax/types";
import { BookBadge } from "@/components/admin/book-badge";
import { ClassifyButtons } from "./classify-buttons";
import { ClosePurchaseInvoiceButton } from "./close-purchase-invoice-button";
import { ConfirmInvoiceButton } from "./confirm-invoice-button";
import { HometaxPanelButton } from "./hometax-panel-button";
import { LinkSalesButton } from "./link-sales-button";
import { RollbackJobButton } from "./rollback-button";
import { isStalledJob } from "@/lib/hometax/upload-shared";

type PendingRow = Pick<
  HometaxInvoiceRow,
  "id" | "book" | "nts_confirm_num" | "write_date" | "supplier" | "invoicee" | "total_amount" | "item_summary" | "match_status" | "notes" | "modify_code" | "sale_id" | "tax_invoice_id"
>;
type OrphanBuyRow = {
  id: string;
  book: Book;
  nts_confirm_num: string;
  write_date: string;
  supplier: { name?: string | null } | null;
  total_amount: number;
  purchase: { id: string; doc_no: string; deleted_at: string | null } | null;
};

const PENDING_LIMIT = 200;

/**
 * 홈택스 수집본 처리 패널 — 옛 '홈택스 대사' 화면에서 사람이 해야 하던 일만 매입·매출 화면으로 옮긴 것.
 * · 매입: 지운 매입의 계산서 [정리 완료] · 분류 대기 [재고 매입]/[비용]
 * · 매출: 직접 발행 계산서를 [기존 매출에 연결](합산 발행은 여러 건) 또는 새 매출로 생성
 * · 매출·매입 공통: 확인이 필요한 수집본(미매칭·후보·불일치)과 [확인 완료] · 엑셀 업로드 이력과 [되돌리기](허용 계정만)
 * 목록 화면을 가리지 않게 [홈택스 계산서] 버튼(HometaxPanelButton) 뒤의 창으로 보여 준다 — 버튼 배지는 사람이 처리할 건수.
 * 처리할 것도 이력도 없으면 버튼도 그리지 않는다. B계좌는 홈택스 대상이 아니다.
 */
export async function HometaxPanel({ view, direction, canRollback }: { view: BookView; direction: HometaxDirection; canRollback: boolean }) {
  const books: Book[] = view === "all" ? ["bk", "sl"] : view === "b" ? [] : [view];
  if (books.length === 0) return null;
  const dirLabel = direction === "sell" ? "매출" : "매입";
  const supabase = await createClient();

  const [pendingRes, jobsRes, orphanRes] = await Promise.all([
    supabase
      .from("hometax_invoice")
      .select("id, book, nts_confirm_num, write_date, supplier, invoicee, total_amount, item_summary, match_status, notes, modify_code, sale_id, tax_invoice_id")
      .in("book", books)
      .eq("direction", direction)
      .is("deleted_at", null)
      .in("match_status", ["unmatched", "candidate", "mismatch"])
      .order("write_date", { ascending: false })
      .order("nts_confirm_num", { ascending: false })
      .limit(PENDING_LIMIT),
    supabase
      .from("hometax_collection_job")
      .select("id, book, direction, job_id, date_type, from_date, to_date, state, found, inserted, updated, error, source, file_name, requested_at, finished_at")
      .in("book", books)
      .eq("direction", direction)
      .eq("source", "excel")
      .order("requested_at", { ascending: false })
      .limit(5),
    // 지운 매입에 남은 공급자 계산서 — 정리할 때까지(0095). 매입 화면에서만.
    direction === "buy"
      ? supabase
          .from("hometax_invoice")
          .select("id, book, nts_confirm_num, write_date, supplier, total_amount, purchase:purchase!hometax_invoice_purchase_id_fkey!inner(id, doc_no, deleted_at)")
          .in("book", books)
          .eq("direction", "buy")
          .is("deleted_at", null)
          .is("resolved_at", null)
          .not("purchase.deleted_at", "is", null)
          .order("write_date", { ascending: true })
          .limit(500)
      : Promise.resolve({ data: [], error: null }),
  ]);
  const pending = (pendingRes.data ?? []) as unknown as PendingRow[];
  const jobs = (jobsRes.data ?? []) as unknown as HometaxJobRow[];
  const orphans = orphanRes.error ? [] : ((orphanRes.data ?? []) as unknown as OrphanBuyRow[]);
  const err = pendingRes.error ?? jobsRes.error;

  if (!err && pending.length === 0 && jobs.length === 0 && orphans.length === 0) return null;

  return (
    <HometaxPanelButton dirLabel={dirLabel} count={pending.length + orphans.length}>
      <section className="flex min-w-0 flex-col gap-3">
        {err ? (
          <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">홈택스 수집본 조회 실패: {err.message}</div>
        ) : null}

        {orphans.length > 0 ? (
          <div className="flex flex-col gap-2 rounded-lg border border-amber-300 bg-amber-50/60 p-3 dark:border-amber-900 dark:bg-amber-950/20">
            <div className="text-sm font-medium text-amber-800 dark:text-amber-200">지운 매입의 계산서 — 정리 필요 ({orphans.length}건)</div>
            <p className="text-xs text-muted-foreground">
              매입을 지웠지만 공급자 계산서는 국세청에 남아 있습니다. 공급자에게 수정세금계산서(−)를 받거나 다른 매입에 반영한 뒤 [정리
              완료]를 누르세요. 다음 엑셀 업로드에서 매입을 다시 만들지 않습니다. 지운 매입과 무관한 새 거래의 계산서라면 [정리 완료] 대신
              매입을 새로 등록하세요.
            </p>
            <ul className="flex flex-col divide-y rounded-md border bg-card text-sm">
              {orphans.map((o) => (
                <li key={o.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                  {view === "all" ? <BookBadge book={o.book} /> : null}
                  <span className="font-mono text-xs tabular-nums">{o.write_date}</span>
                  <span className="min-w-0 flex-1 truncate">{o.supplier?.name ?? "—"}</span>
                  <span className="text-xs text-muted-foreground">
                    지운 매입 <span className="font-mono">{o.purchase?.doc_no ?? "—"}</span>
                  </span>
                  <span className="tabular-nums">{fmtKrw(Number(o.total_amount))}</span>
                  <span className="font-mono text-[10px] text-muted-foreground" title="국세청 승인번호">
                    {o.nts_confirm_num}
                  </span>
                  <ClosePurchaseInvoiceButton
                    hometaxInvoiceId={o.id}
                    label={`${o.supplier?.name ?? "공급자"} ${o.write_date} ${fmtKrw(Number(o.total_amount))} (지운 매입 ${o.purchase?.doc_no ?? "—"})`}
                  />
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {pending.length > 0 ? (
          <div className="rounded-lg border bg-card">
            <div className="px-3 py-2 text-sm font-medium">
              확인 필요 {pending.length}
              {pending.length >= PENDING_LIMIT ? "+" : ""}건
              <span className="mt-0.5 block text-xs font-normal text-muted-foreground">
                {direction === "buy"
                  ? "분류 대기는 [재고 매입]/[비용]을 누르면 매입·영수증이 만들어집니다. 그 밖은 매입을 고친 뒤 엑셀을 다시 올리거나, 볼 것만 봤으면 [확인 완료]."
                  : "자동으로 짝짓지 못한 계산서입니다 — 이미 등록한 매출이 있으면 [기존 매출에 연결](여러 납품을 한 장으로 발행했으면 모두 선택), 수정세금계산서처럼 볼 것만 봤으면 [확인 완료]."}
              </span>
            </div>
            <ul className="flex max-h-80 flex-col divide-y overflow-auto border-t text-sm">
              {pending.map((r) => {
                const party = direction === "sell" ? r.invoicee : r.supplier;
                const st = HOMETAX_MATCH_STATUS_LABEL[r.match_status] ?? { label: r.match_status, cls: "" };
                const waiting = direction === "buy" && r.match_status === "candidate" && (r.notes ?? "").startsWith("분류 대기");
              // 매출에 붙일 수 있는 계산서 — 정상(+) 계산서이고 아직 어느 매출에도 연결되지 않은 것(수정분·지운 매출의 계산서 제외).
              const canLink = direction === "sell" && Number(r.total_amount) > 0 && (r.modify_code ?? 0) === 0 && !r.sale_id && !r.tax_invoice_id;
                return (
                  <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                    {view === "all" ? <BookBadge book={r.book} /> : null}
                    <span className="font-mono text-xs tabular-nums">{r.write_date}</span>
                    <span className="min-w-0 flex-1 truncate">
                      {party?.name ?? "—"}
                      {r.item_summary ? <span className="ml-2 text-xs text-muted-foreground">{r.item_summary}</span> : null}
                    </span>
                    <span className="tabular-nums">{fmtKrw(Number(r.total_amount))}</span>
                    {waiting ? (
                      <ClassifyButtons nts={r.nts_confirm_num} supplierName={r.supplier?.name ?? null} suggestion={looksLikeInventory(r.item_summary) ? "inventory" : "expense"} />
                    ) : (
                      <>
                        <span className={`inline-flex h-5 items-center rounded-full px-2 text-xs ${st.cls}`}>{st.label}</span>
                        {r.notes ? (
                          <span className="max-w-[16rem] truncate text-xs text-muted-foreground" title={r.notes}>
                            {r.notes}
                          </span>
                        ) : null}
                        {canLink ? <LinkSalesButton id={r.id} /> : null}
                      <ConfirmInvoiceButton id={r.id} label={`${party?.name ?? "거래처"} ${r.write_date} ${fmtKrw(Number(r.total_amount))}`} />
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}

        {jobs.length > 0 ? (
          <div className="rounded-lg border bg-card">
            <div className="px-3 py-2 text-sm font-medium">엑셀 업로드 이력 (최근 {jobs.length}건)</div>
            <ul className="flex flex-col divide-y border-t text-xs">
              {jobs.map((j) => {
                // 서버가 끊겨(시간 초과 등) '진행'으로 남은 작업 — 중간 저장된 쓰기 내역으로 되돌릴 수 있다.
                const stalled = isStalledJob(j);
                return (
                  <li key={j.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                    <span className="tabular-nums">{fmtKstDateTime(j.requested_at)}</span>
                    <span>{BOOK_LABEL[j.book]}</span>
                    <span className="tabular-nums text-muted-foreground">
                      {j.from_date} ~ {j.to_date}
                    </span>
                    <span
                      className={`inline-flex h-5 items-center rounded-full px-2 ${
                        j.state === "done"
                          ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300"
                          : j.state === "failed" || stalled
                            ? "bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-300"
                            : "bg-zinc-100 text-zinc-700 dark:bg-zinc-800/60 dark:text-zinc-300"
                      }`}
                    >
                      {j.state === "done" ? "완료" : j.state === "failed" ? "실패" : j.state === "rolled_back" ? "되돌림" : stalled ? "중단" : "진행"}
                    </span>
                    <span className={`min-w-0 flex-1 truncate ${j.error ? "text-destructive" : "text-muted-foreground"}`}>
                      {j.error ?? (stalled ? `${j.file_name ?? "엑셀"} · 반영 도중 끊겼습니다 — 되돌린 뒤 다시 올려 주세요` : `${j.file_name ?? "엑셀"} · ${j.found ?? 0}건 · 신규 ${j.inserted ?? 0}`)}
                    </span>
                    {canRollback && (j.state === "done" || j.state === "failed" || stalled) ? (
                      <RollbackJobButton
                        jobId={j.id}
                        label={`${fmtKstDateTime(j.requested_at)} · ${BOOK_LABEL[j.book]} · ${j.file_name ?? "엑셀"} · ${j.from_date} ~ ${j.to_date} · ${j.found ?? 0}건`}
                      />
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
      </section>
    </HometaxPanelButton>
  );
}
