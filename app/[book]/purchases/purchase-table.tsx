"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import {
  BanknoteIcon,
  PackageCheckIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { toast } from "sonner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { type Book, type BookView } from "@/lib/book";
import { BookBadge } from "@/components/admin/book-badge";
import { NoteCell, NoteLogBadge, PhotoCountBadge } from "@/components/admin/note-cell";
import {
  PurchaseFormDialog,
  type Partner,
  type Item,
  type RebarSpec,
  type PurchaseRow,
  type SiteOption,
} from "./purchase-form-dialog";
import { markPurchaseReceived } from "./actions";
import { PurchaseDeleteDialog } from "./purchase-delete-dialog";
import { fmtKrw } from "@/lib/format";
import { isHometaxPlaceholderLine } from "@/lib/purchase-line-draft";
import { purchaseLifecycleProgress } from "@/lib/purchase-lifecycle";
import { PayDialog, type BankAccount } from "./pay-dialog";

type PurchaseLine = {
  id: string;
  acquired_qty: number;
  acquired_unit: string;
  unit_price_krw: number;
  actual_weight_kg: number | null;
  theoretical_weight_kg: number | null;
  notes?: string | null;
  item: { id: string; name: string; code: string } | null;
};

/**
 * 홈택스 생성 매입의 라인이 아직 금액 1줄(철제 직접입력 '홈택스 계산서분 — …', 수량 1 ea)뿐인지 — 품목·중량 미정.
 * 수정(0093)에서 그 줄을 지우고 실제 품목을 넣으면 꺼진다.
 */
function isItemsPending(p: PurchaseListRow): boolean {
  const lines = p.purchase_line ?? [];
  return (
    lines.length > 0 &&
    lines.every((l) => isHometaxPlaceholderLine({ itemId: l.item?.id ?? "", unit: l.acquired_unit, qty: Number(l.acquired_qty), notes: l.notes }))
  );
}

export type PurchaseListRow = {
  id: string;
  book: Book;
  doc_no: string;
  ordered_on: string;
  delivered_on: string | null;
  paid_on: string | null;
  payment_due_on: string | null;
  status: string;
  subtotal_krw: number;
  vat_krw: number;
  total_krw: number;
  is_documented: boolean;
  tax_doc_type: string;
  tax_doc_no: string | null;
  /** 출처(0092) — hometax: 홈택스 매입 수집본에서 자동 생성. 라인이 금액 1줄(철제 직접입력)뿐이면 '품목 미정' */
  origin?: string | null;
  origin_ref?: string | null;
  tax_invoice_received_on: string | null;
  partner_id: string;
  site_id: string | null;
  site_name: string | null;
  notes: string | null;
  /** 이미 나간 출금(지운 매입에서 옮겨 온 결제 등) — 결제완료 전 매입의 일부 지급 표시. */
  paid_krw?: number;
  /** 상세에서 남긴 메모 기록(0081) — 건수와 가장 최근 1건. */
  memo_count?: Array<{ count: number }>;
  latest_memo?: Array<{ body: string; created_at: string }>;
  doc_count?: Array<{ count: number }>; // 사진 장수(0099)
  partner: { id: string; name: string; code: string } | null;
  site: { id: string; name: string; code: string } | null;
  purchase_line: PurchaseLine[];
};

const STATUS_LABEL: Record<string, { label: string; className: string }> = {
  ordered:         { label: "발주",     className: "bg-zinc-100 text-zinc-700 dark:bg-zinc-800/60 dark:text-zinc-300" },
  in_stock:        { label: "입고완료", className: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300" },
  partial_out:     { label: "일부 출고",className: "bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300" },
  depleted:        { label: "전량 출고",className: "bg-blue-100 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300" },
  transferred_out: { label: "이관",     className: "bg-purple-100 text-purple-700 dark:bg-purple-950/50 dark:text-purple-300" },
  scrapped:        { label: "폐기",     className: "bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-300" },
};

function StatusBadge({ status }: { status: string }) {
  const s = STATUS_LABEL[status] ?? { label: status, className: "" };
  return (
    <span className={`inline-flex h-5 items-center rounded-full px-2 text-xs ${s.className}`}>
      {s.label}
    </span>
  );
}

/** 거래 라이프사이클 진행률 — 4단계 중 완료 수(목록 배지). 상세 PurchaseLifecyclePanel 과 같은 기준. */
function ProgressBadge({ p }: { p: PurchaseListRow }) {
  const { done, total } = purchaseLifecycleProgress(p);
  const full = done === total;
  return (
    <div
      className={`mt-0.5 text-[10px] tabular-nums ${full ? "font-medium text-emerald-600 dark:text-emerald-400" : "text-muted-foreground"}`}
    >
      {done}/{total}단계
    </div>
  );
}

function PaidBadge({ paidOn, dueOn, paid, total }: { paidOn: string | null; dueOn: string | null; paid: number; total: number }) {
  if (paidOn) {
    return (
      <span className="inline-flex h-5 items-center rounded-full bg-emerald-100 px-2 text-xs text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
        결제 {paidOn}
      </span>
    );
  }
  // 지운 매입에서 옮겨 온 출금 — 다 냈으면 '출금 완료', 일부면 남은 금액.
  if (paid > 0) {
    return paid >= total ? (
      <span className="inline-flex h-5 items-center rounded-full bg-emerald-100 px-2 text-xs text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
        출금 완료
      </span>
    ) : (
      <span className="text-xs text-amber-700 dark:text-amber-400">남은 {fmtKrw(total - paid)}</span>
    );
  }
  if (dueOn) {
    return (
      <span className="text-xs text-muted-foreground">
        예정 {dueOn}
      </span>
    );
  }
  return <span className="text-xs text-muted-foreground">—</span>;
}

export function PurchaseTable({
  purchases,
  partners,
  items,
  rebarSpecs,
  bankAccounts,
  sites,
  view,
  deleteBooks,
}: {
  purchases: PurchaseListRow[];
  partners: Partner[];
  items: Item[];
  rebarSpecs: RebarSpec[];
  bankAccounts: BankAccount[];
  sites: SiteOption[];
  view: BookView;
  /** 삭제할 수 있는 책(소유자인 책, 0105) — 그 책 매입에만 삭제 버튼을 낸다. */
  deleteBooks: Book[];
}) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<PurchaseRow | null>(null);
  const [payTarget, setPayTarget] = useState<PurchaseListRow | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<PurchaseListRow | null>(null);
  const [, startTransition] = useTransition();

  function openCreate() {
    setEditing(null);
    setOpen(true);
  }
  function openEdit(p: PurchaseListRow) {
    setEditing({
      id: p.id,
      book: p.book,
      doc_no: p.doc_no,
      partner_id: p.partner_id,
      site_id: p.site_id,
      site_name: p.site?.name ?? p.site_name,
      ordered_on: p.ordered_on,
      delivered_on: p.delivered_on,
      paid_on: p.paid_on,
      payment_due_on: p.payment_due_on,
      status: p.status,
      is_documented: p.is_documented,
      tax_doc_type: p.tax_doc_type,
      tax_doc_no: p.tax_doc_no,
      notes: p.notes,
    });
    setOpen(true);
  }
  function handleReceived(p: PurchaseListRow) {
    if (p.status !== "ordered") return;
    if (!window.confirm(`[${p.doc_no}] 입고완료로 처리하시겠습니까?`)) return;
    startTransition(async () => {
      const r = await markPurchaseReceived(p.id);
      if (r.ok) toast.success("입고완료 처리됨");
      else toast.error(r.error);
    });
  }
  function handlePaid(p: PurchaseListRow) {
    if (p.paid_on) return;
    setPayTarget(p);
  }
  function handleDelete(p: PurchaseListRow) {
    setDeleteTarget(p);
  }

  return (
    <>
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          총 <span className="font-medium text-foreground">{purchases.length}</span>건
        </p>
        <Button onClick={openCreate} size="sm">
          <PlusIcon className="size-4" />
          신규 매입
        </Button>
      </div>

      <div className="rounded-lg border bg-card overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-32">문서</TableHead>
              <TableHead className="w-24">책</TableHead>
              <TableHead className="w-28">날짜</TableHead>
              <TableHead className="w-44">매입처</TableHead>
              <TableHead>품목</TableHead>
              <TableHead className="w-28 text-right">합계</TableHead>
              <TableHead className="w-24 text-center">상태</TableHead>
              <TableHead className="w-32 text-center">결제</TableHead>
              <TableHead className="w-24">메모</TableHead>
              <TableHead className="w-32 text-right">액션</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {purchases.length === 0 ? (
              <TableRow>
                <TableCell colSpan={10} className="py-12 text-center text-muted-foreground">
                  등록된 매입이 없습니다.{" "}
                  <button onClick={openCreate} className="underline">신규 추가</button>
                </TableCell>
              </TableRow>
            ) : (
              purchases.map((p) => {
                const firstLine = p.purchase_line?.[0];
                const lineCount = p.purchase_line?.length ?? 0;
                let itemSummary = "—";
                if (firstLine) {
                  const w = firstLine.actual_weight_kg ?? firstLine.theoretical_weight_kg;
                  const wStr = w ? ` (${Math.round(w).toLocaleString()}kg)` : "";
                  itemSummary = `${firstLine.item?.name ?? "—"} · ${firstLine.acquired_qty}${firstLine.acquired_unit}${wStr}${lineCount > 1 ? ` 외 ${lineCount - 1}건` : ""}`;
                }
                return (
                  <TableRow key={p.id}>
                    <TableCell className="font-mono text-xs">
                      <Link
                        href={`/${view}/purchases/${p.id}`}
                        className="hover:underline"
                      >
                        {p.doc_no}
                      </Link>
                      {!p.is_documented ? (
                        <div className="text-[10px] text-amber-600">무자료</div>
                      ) : null}
                      {p.origin === "hometax" ? (
                        <div className="mt-0.5 flex flex-wrap gap-1">
                          <span
                            className="inline-flex items-center gap-1 rounded bg-orange-100 px-1 py-0 text-[9px] font-medium text-orange-700 dark:bg-orange-950/40 dark:text-orange-300"
                            title={`홈택스 매입 계산서로 자동 생성${p.origin_ref ? ` · 승인 …${p.origin_ref.slice(-6)}` : ""}`}
                          >
                            <span className="size-1.5 rounded-full bg-orange-500" />
                            홈택스
                          </span>
                          {isItemsPending(p) ? (
                            <span className="inline-flex items-center rounded border border-red-300 px-1 py-0 text-[9px] font-medium text-red-700 dark:border-red-800 dark:text-red-300" title="금액 1줄만 있고 품목·중량이 없어 재고에 안 잡힘 — 수정에서 품목을 채우세요">
                              품목 미정
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                      {p.tax_doc_no ? (
                        <div className="text-[10px] text-muted-foreground">{p.tax_doc_no}</div>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <BookBadge book={p.book} />
                    </TableCell>
                    <TableCell className="text-xs">
                      <div>{p.ordered_on}</div>
                      {p.delivered_on && p.delivered_on !== p.ordered_on ? (
                        <div className="text-muted-foreground">입고 {p.delivered_on}</div>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <div className="font-medium">{p.partner?.name ?? "—"}</div>
                      {p.site?.name || p.site_name ? (
                        <div className="text-xs text-muted-foreground">{p.site?.name ?? p.site_name}</div>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-sm">{itemSummary}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {fmtKrw(p.total_krw)}
                    </TableCell>
                    <TableCell className="text-center">
                      <StatusBadge status={p.status} />
                      <ProgressBadge p={p} />
                    </TableCell>
                    <TableCell className="text-center">
                      <PaidBadge paidOn={p.paid_on} dueOn={p.payment_due_on} paid={p.paid_krw ?? 0} total={p.total_krw} />
                    </TableCell>
                    <TableCell>
                      {/* 등록 메모(purchase.notes) + 상세에서 남긴 기록 건수(툴팁에 최근 1건) */}
                      <div className="flex flex-wrap items-center gap-1">
                        {p.notes || !p.memo_count?.[0]?.count ? <NoteCell text={p.notes} /> : null}
                        {p.memo_count?.[0]?.count ? (
                          <NoteLogBadge count={p.memo_count[0].count} latest={p.latest_memo?.[0] ?? null} />
                        ) : null}
                        {p.doc_count?.[0]?.count ? <PhotoCountBadge count={p.doc_count[0].count} /> : null}
                      </div>
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-0.5">
                        {p.status === "ordered" ? (
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            onClick={() => handleReceived(p)}
                            aria-label="입고완료"
                          >
                            <PackageCheckIcon className="text-emerald-600" />
                          </Button>
                        ) : null}
                        {!p.paid_on ? (
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            onClick={() => handlePaid(p)}
                            aria-label="결제완료"
                          >
                            <BanknoteIcon className="text-blue-600" />
                          </Button>
                        ) : null}
                        <Button size="icon-xs" variant="ghost" onClick={() => openEdit(p)} aria-label="수정">
                          <PencilIcon />
                        </Button>
                        {deleteBooks.includes(p.book) ? (
                          <Button size="icon-xs" variant="ghost" onClick={() => handleDelete(p)} aria-label="삭제">
                            <Trash2Icon className="text-destructive" />
                          </Button>
                        ) : null}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>

      <PurchaseFormDialog
        open={open}
        onOpenChange={setOpen}
        editing={editing}
        view={view}
        partners={partners}
        items={items}
        rebarSpecs={rebarSpecs}
        sites={sites}
      />

      {payTarget ? (
        <PayDialog
          purchase={payTarget}
          bankAccounts={bankAccounts}
          onClose={() => setPayTarget(null)}
        />
      ) : null}
      {deleteTarget ? (
        <PurchaseDeleteDialog
          purchaseId={deleteTarget.id}
          docNo={deleteTarget.doc_no}
          onClose={() => setDeleteTarget(null)}
          onDeleted={() => setDeleteTarget(null)}
        />
      ) : null}
    </>
  );
}

