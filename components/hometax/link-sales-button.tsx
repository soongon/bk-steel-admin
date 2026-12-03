"use client";

import { useMemo, useState, useTransition } from "react";
import { unstable_isUnrecognizedActionError, useRouter } from "next/navigation";
import { Loader2Icon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { fmtKrw } from "@/lib/format";
import { planSplit } from "@/lib/hometax/combine";
import type { LinkOptions } from "@/lib/hometax/link";
import { createSaleForInvoice, getSaleLinkOptions, linkInvoiceToSalesAction } from "./actions";

function actionError(e: unknown): string {
  return unstable_isUnrecognizedActionError(e)
    ? "새 버전이 배포됐습니다 — 새로고침한 뒤 다시 해 주세요."
    : "요청이 실패했습니다 — 연결을 확인하고 다시 해 주세요.";
}
const signed = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(Math.round(n)).toLocaleString("ko-KR")}`;

/**
 * 매출 '확인 필요' 줄의 [기존 매출에 연결] — 홈택스에서 직접 발행한 계산서를 이미 등록한 매출에 붙인다.
 * 같은 거래처의 미발행 매출을 보여 주고, 한 건 또는 여러 건(여러 납품을 한 장으로 합쳐 발행한 경우)을 고른다.
 * 고른 합계가 계산서와 다르면 차액을 대표 매출에 조정 라인으로 넣는 데 동의해야 한다(한도 밖이면 막는다).
 * 맞는 매출이 없으면 같은 창에서 [새 매출로 생성].
 */
export function LinkSalesButton({ id }: { id: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<LinkOptions | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [adjust, setAdjust] = useState(false);
  const [reason, setReason] = useState("");
  const [confirmCreate, setConfirmCreate] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function openDialog() {
    setOpen(true);
    setOptions(null);
    setPicked(new Set());
    setAdjust(false);
    setReason("");
    setConfirmCreate(false);
    setError(null);
    startTransition(async () => {
      try {
        const r = await getSaleLinkOptions(id);
        if (r.ok) {
          setOptions(r.options);
          setPicked(new Set(r.options.suggested));
        } else setError(r.error);
      } catch (e) {
        setError(actionError(e));
      }
    });
  }

  const inv = options?.invoice ?? null;
  const chosen = useMemo(() => (options ? options.candidates.filter((c) => picked.has(c.id)) : []), [options, picked]);
  const plan = useMemo(() => (inv ? planSplit({ supply: inv.supply, vat: inv.vat, total: inv.total }, chosen) : null), [inv, chosen]);
  const primary = plan ? chosen.find((c) => c.id === plan.primaryId) : null;
  const sum = chosen.reduce((n, c) => n + c.total_krw, 0);
  const canLink = !!plan && plan.withinTolerance && (!plan.needsAdjust || adjust);

  function toggle(saleId: string) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(saleId)) next.delete(saleId);
      else next.add(saleId);
      return next;
    });
    setAdjust(false);
    setError(null);
  }

  function finish(message: string) {
    toast.success(message, { duration: 8000 });
    setOpen(false);
    router.refresh();
  }

  function link() {
    if (!canLink) return;
    setError(null);
    startTransition(async () => {
      try {
        const r = await linkInvoiceToSalesAction(id, [...picked], adjust, reason);
        if (r.ok) finish(r.message);
        else {
          setError(r.error);
          router.refresh();
        }
      } catch (e) {
        setError(`${actionError(e)} 일부만 처리됐을 수 있으니 매출을 확인하세요.`);
      }
    });
  }

  function createNew() {
    setError(null);
    startTransition(async () => {
      try {
        const r = await createSaleForInvoice(id);
        if (r.ok) finish(r.message);
        else {
          setError(r.error);
          setConfirmCreate(false);
        }
      } catch (e) {
        setError(actionError(e));
      }
    });
  }

  return (
    <>
      <Button size="xs" variant="outline" onClick={openDialog}>
        기존 매출에 연결
      </Button>
      <Dialog
        open={open}
        onOpenChange={(o) => {
          if (!pending) setOpen(o);
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>기존 매출에 연결</DialogTitle>
            <DialogDescription>
              홈택스에서 직접 발행한 계산서를 이미 등록한 매출에 붙입니다. 여러 납품을 한 장으로 발행했으면 해당 매출을 모두 고르세요.
            </DialogDescription>
          </DialogHeader>

          {!options && !error ? (
            <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
              <Loader2Icon className="size-4 animate-spin" /> 연결할 수 있는 매출을 찾는 중…
            </p>
          ) : null}

          {inv ? (
            <div className="flex min-w-0 flex-col gap-3 text-sm">
              <div className="rounded-md border bg-muted/40 p-3">
                <div className="font-medium">
                  {inv.party} · 작성일 {inv.write_date} · <span className="tabular-nums">{fmtKrw(inv.total)}</span>
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground">
                  공급가액 {fmtKrw(inv.supply)} · 세액 {fmtKrw(inv.vat)}
                  {inv.item_summary ? ` · ${inv.item_summary}` : ""} · 승인번호 <span className="font-mono">{inv.nts}</span>
                </div>
              </div>

              {options!.candidates.length === 0 ? (
                <p className="rounded-md border border-dashed p-3 text-muted-foreground">
                  이 거래처의 미발행 자료 매출이 없습니다(작성일 180일 전 ~ 31일 뒤). 시스템에 등록하지 않은 거래면 [새 매출로 생성]을 누르세요.
                </p>
              ) : (
                <ul className="max-h-[40vh] divide-y overflow-auto rounded-md border">
                  {options!.candidates.map((c) => (
                    <li key={c.id}>
                      <label className="flex cursor-pointer items-center gap-3 px-3 py-2 hover:bg-muted/50">
                        <input type="checkbox" className="size-4 accent-foreground" checked={picked.has(c.id)} disabled={pending} onChange={() => toggle(c.id)} />
                        <span className="font-mono text-xs">{c.doc_no}</span>
                        <span className="text-xs tabular-nums text-muted-foreground">{c.ordered_on}</span>
                        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{c.site_name ?? ""}</span>
                        {c.settled ? <span className="text-[10px] text-muted-foreground">수금완료</span> : null}
                        <span className="tabular-nums">{fmtKrw(c.total_krw)}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              )}

              {plan ? (
                <div className="flex flex-col gap-2 rounded-md border p-3">
                  <div className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
                    <span>
                      고른 매출 {chosen.length}건 합계 <b>{fmtKrw(sum)}</b>
                    </span>
                    <span>계산서 {fmtKrw(inv.total)}</span>
                    <span className={plan.diff.total === 0 && !plan.needsAdjust ? "text-emerald-600" : "text-amber-600"}>
                      차액 {signed(plan.diff.total)}원{plan.diff.total === 0 && !plan.needsAdjust ? " — 일치" : ""}
                    </span>
                  </div>
                  {!plan.withinTolerance ? (
                    <p className="text-xs text-destructive">
                      차이가 너무 큽니다(계산서의 10% 또는 10만 원 초과) — 매출을 더 고르거나, 매출 금액을 먼저 고친 뒤 연결하세요.
                    </p>
                  ) : plan.needsAdjust ? (
                    <label className="flex items-start gap-2 text-xs">
                      <input type="checkbox" className="mt-0.5 size-3.5 accent-foreground" checked={adjust} disabled={pending} onChange={(e) => setAdjust(e.target.checked)} />
                      <span>
                        계산서 금액으로 맞춤 — 매출 <span className="font-mono">{primary?.doc_no}</span>에 조정 라인 1줄(공급가액 {signed(plan.diff.supply)}, 세액{" "}
                        {signed(plan.diff.vat)})을 추가합니다. 기존 품목 라인은 그대로 둡니다
                        {primary?.settled ? ". 수금완료 매출이라 입금 기록도 계산서 금액으로 맞춥니다" : ""}.
                      </span>
                    </label>
                  ) : null}
                  {chosen.length > 1 ? (
                    <p className="text-xs text-muted-foreground">
                      계산서 한 장을 매출 {chosen.length}건에 나눠 기록합니다. 승인번호는 <span className="font-mono">{primary?.doc_no}</span>의 발행 기록에 남고, 나머지
                      매출도 발행된 것으로 표시됩니다.
                    </p>
                  ) : null}
                  <Input value={reason} maxLength={300} disabled={pending} onChange={(e) => setReason(e.target.value)} placeholder="메모 (선택) — 예: 11월 납품 3건 합산 발행" />
                </div>
              ) : null}
            </div>
          ) : null}

          {error ? <p className="text-sm text-destructive">{error}</p> : null}

          {confirmCreate ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50/60 p-3 text-xs dark:border-amber-900 dark:bg-amber-950/20">
              <span>이 계산서 금액으로 새 매출을 만듭니다(금액 한 줄 · 품목 미정). 이미 등록한 매출이 있다면 매출이 이중으로 잡힙니다.</span>
              <span className="flex gap-2">
                <Button size="xs" variant="outline" onClick={() => setConfirmCreate(false)} disabled={pending}>
                  취소
                </Button>
                <Button size="xs" onClick={createNew} disabled={pending}>
                  {pending ? "만드는 중…" : "새 매출 만들기"}
                </Button>
              </span>
            </div>
          ) : null}

          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={pending}>
              닫기
            </Button>
            {inv && !confirmCreate ? (
              <Button variant="outline" onClick={() => setConfirmCreate(true)} disabled={pending}>
                새 매출로 생성
              </Button>
            ) : null}
            <Button onClick={link} disabled={pending || !canLink}>
              {pending && options ? "처리 중…" : chosen.length > 1 ? `매출 ${chosen.length}건에 연결` : "연결"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
