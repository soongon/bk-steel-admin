"use client";

import { useRef, useState, useTransition } from "react";
import { unstable_isUnrecognizedActionError, useRouter } from "next/navigation";
import { FileSpreadsheetIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { BOOK_LABEL, type BookView } from "@/lib/book";
import { fmtKrw } from "@/lib/format";
import type { HometaxDirection } from "@/lib/hometax/types";
import { HOMETAX_CASE_LABEL, HOMETAX_UPLOAD_MAX_BYTES, type UploadCaseTone, type UploadPreview } from "@/lib/hometax/upload-shared";
import { applyHometaxExcel, previewHometaxExcel } from "./upload-actions";

const TONE_CLS: Record<UploadCaseTone, string> = {
  auto: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300",
  review: "bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300",
  skip: "bg-zinc-100 text-zinc-500 dark:bg-zinc-800/60 dark:text-zinc-400",
};
const caseInfo = (c: string) => HOMETAX_CASE_LABEL[c] ?? { label: c, tone: "review" as const };

/** 서버 액션 호출 자체가 실패했을 때(연결 끊김·새 배포·시간 초과) — 화면 오류 대신 안내로. */
function actionError(e: unknown): string {
  return unstable_isUnrecognizedActionError(e)
    ? "새 버전이 배포됐습니다 — 새로고침한 뒤 다시 해 주세요."
    : "요청이 실패했습니다 — 연결을 확인하고 다시 해 주세요.";
}

/** 요약 한 줄 — "매입 생성 3 · 분류 대기 10" */
function summaryLine(summary: Record<string, number>): string {
  const byLabel = new Map<string, number>();
  for (const [k, n] of Object.entries(summary)) {
    if (!n) continue;
    const { label } = caseInfo(k);
    byLabel.set(label, (byLabel.get(label) ?? 0) + n);
  }
  return [...byLabel].map(([l, n]) => `${l} ${n}`).join(" · ");
}

/**
 * [홈택스 매출/매입 엑셀] — 팝빌에서 내려받은 홈택스 전자세금계산서 목록(xlsx)을 올려 매출 또는 매입에 반영한다.
 * 1) 파일 선택 → 미리보기(쓰기 없음) 2) 내용 확인 → [반영]. 매출 화면엔 매출 파일, 매입 화면엔 매입 파일(방향이 다른 파일은 서버가 막는다).
 * 매출·매입 전체 보기 화면에서 허용 계정에게만 렌더된다(각 page.tsx) — 서버 액션도 같은 검사를 한다. 되돌리기는 같은 화면 [홈택스 계산서] 버튼의 엑셀 업로드 이력(hometax-panel).
 */
export function HometaxUploadButton({ view, direction }: { view: BookView; direction: HometaxDirection }) {
  const dirLabel = direction === "sell" ? "매출" : "매입";
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<UploadPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [phase, setPhase] = useState<"preview" | "apply" | null>(null);

  function reset() {
    setFile(null);
    setPreview(null);
    setError(null);
    if (inputRef.current) inputRef.current.value = "";
  }
  function form(f: File) {
    const fd = new FormData();
    fd.set("book", view);
    fd.set("direction", direction);
    fd.set("file", f);
    return fd;
  }
  function runPreview(f: File) {
    setError(null);
    setPreview(null);
    // 서버 액션 상한(4MB)을 넘는 파일은 요청 자체가 거부되므로 보내기 전에 막는다(서버도 같은 값으로 검사).
    if (f.size > HOMETAX_UPLOAD_MAX_BYTES) {
      setError("파일이 너무 큽니다(3MB 초과) — 기간을 나눠 내려받아 주세요.");
      return;
    }
    setPhase("preview");
    start(async () => {
      try {
        const r = await previewHometaxExcel(form(f));
        if (r.ok) setPreview(r.preview);
        else setError(r.error);
      } catch (e) {
        setError(actionError(e));
      }
      setPhase(null);
    });
  }
  function runApply() {
    if (!file) return;
    setError(null);
    setPhase("apply");
    start(async () => {
      let r: Awaited<ReturnType<typeof applyHometaxExcel>>;
      try {
        r = await applyHometaxExcel(form(file));
      } catch (e) {
        // 응답을 못 받았을 뿐 서버에서는 반영됐을 수 있다 — 이력을 보고 판단하게 한다.
        setPhase(null);
        setError(`${actionError(e)} 반영이 일부 됐을 수 있으니 [홈택스 계산서] 버튼의 엑셀 업로드 이력을 먼저 확인하세요.`);
        router.refresh();
        return;
      }
      setPhase(null);
      if (!r.ok) {
        setError(r.error);
        router.refresh();
        return;
      }
      const parts = [
        r.preview.counts.buy ? `매입 ${r.preview.counts.buy}건(${summaryLine(r.preview.buySummary)})` : "",
        r.preview.counts.sell ? `매출 ${r.preview.counts.sell}건(${summaryLine(r.preview.sellSummary)})` : "",
      ].filter(Boolean);
      toast.success(`홈택스 엑셀 반영 완료 — ${parts.join(" · ")} · 되돌리기는 [홈택스 계산서] 버튼의 엑셀 업로드 이력에서`, { duration: 10000 });
      setOpen(false);
      reset();
      router.refresh();
    });
  }

  const autoCount = preview ? preview.rows.filter((r) => caseInfo(r.case).tone === "auto").length : 0;
  const reviewCount = preview ? preview.rows.filter((r) => caseInfo(r.case).tone === "review").length : 0;

  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        <FileSpreadsheetIcon className="size-4" /> 홈택스 {dirLabel} 엑셀
      </Button>
      <Dialog
        open={open}
        onOpenChange={(o) => {
          if (pending) return;
          setOpen(o);
          if (!o) reset();
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-4xl">
          <DialogHeader>
            <DialogTitle>홈택스 {dirLabel} 엑셀 업로드</DialogTitle>
            <DialogDescription>
              팝빌에서 내려받은 홈택스 {dirLabel} 전자세금계산서 목록(xlsx)을 그대로 올리세요. 미리보기로 확인한 뒤 반영하며, 이미 반영한 계산서는
              승인번호로 걸러지므로 기간이 겹쳐도 됩니다. 반영한 뒤 되돌리려면 [홈택스 계산서] 버튼의 엑셀 업로드 이력에서 [되돌리기]를 누르세요.
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-3">
            <input
              ref={inputRef}
              type="file"
              accept=".xlsx"
              disabled={pending}
              className="block w-full rounded-md border text-sm file:mr-3 file:border-0 file:bg-muted file:px-3 file:py-2 file:text-sm"
              onChange={(e) => {
                const f = e.target.files?.[0] ?? null;
                setFile(f);
                if (f) runPreview(f);
                else setPreview(null);
              }}
            />
            {phase === "preview" ? <p className="text-sm text-muted-foreground">엑셀을 읽고 대조하는 중...</p> : null}
            {error ? <p className="text-sm text-destructive">{error}</p> : null}

            {preview ? (
              <>
                <div className="rounded-md border bg-muted/40 p-3 text-sm">
                  <div className="font-medium">
                    {BOOK_LABEL[preview.book]} · 작성일 {preview.dateRange?.from} ~ {preview.dateRange?.to} · 매입 {preview.counts.buy}건 · 매출{" "}
                    {preview.counts.sell}건
                  </div>
                  {preview.counts.buy ? <div className="mt-1 text-xs text-muted-foreground">매입: {summaryLine(preview.buySummary)}</div> : null}
                  {preview.counts.sell ? <div className="mt-1 text-xs text-muted-foreground">매출: {summaryLine(preview.sellSummary)}</div> : null}
                  <div className="mt-1 text-xs text-muted-foreground">
                    반영하면 자동 처리 {autoCount}건, 확인 필요 {reviewCount}건(수집본만 저장 — 아래 표의 대기·확인 건은 반영 뒤 [홈택스 계산서] 버튼에서 따로 처리).
                  </div>
                  {preview.counts.skipped ? (
                    <div className="mt-1 text-xs text-amber-700 dark:text-amber-300">
                      건너뛴 행 {preview.counts.skipped}건 — {preview.skipped[0]?.reason}
                    </div>
                  ) : null}
                </div>

                <div className="max-h-[45vh] overflow-auto rounded-md border text-xs">
                  <table className="w-full">
                    <thead className="sticky top-0 bg-card text-left text-muted-foreground">
                      <tr className="border-b">
                        <th className="px-2 py-1.5 font-medium">구분</th>
                        <th className="px-2 py-1.5 font-medium">처리</th>
                        <th className="px-2 py-1.5 font-medium">작성일</th>
                        <th className="px-2 py-1.5 font-medium">거래처</th>
                        <th className="px-2 py-1.5 text-right font-medium">합계</th>
                        <th className="px-2 py-1.5 font-medium">품목 · 설명</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.rows.map((r, i) => {
                        const c = caseInfo(r.case);
                        return (
                          <tr key={i} className="border-b last:border-0 align-top">
                            <td className="px-2 py-1.5 whitespace-nowrap">{r.direction === "buy" ? "매입" : "매출"}</td>
                            <td className="px-2 py-1.5 whitespace-nowrap">
                              <span className={`inline-flex h-5 items-center rounded-full px-2 ${TONE_CLS[c.tone]}`}>{c.label}</span>
                            </td>
                            <td className="px-2 py-1.5 whitespace-nowrap tabular-nums">{r.write_date}</td>
                            <td className="px-2 py-1.5">{r.party}</td>
                            <td className="px-2 py-1.5 text-right whitespace-nowrap tabular-nums">{fmtKrw(r.total)}</td>
                            <td className="px-2 py-1.5 text-muted-foreground">
                              {r.item ? <span className="text-foreground">{r.item} · </span> : null}
                              {r.note}
                              {r.docNo ? <span className="ml-1 font-mono">({r.docNo})</span> : null}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {preview.systemOnly.length > 0 ? (
                  <div className="rounded-md border border-amber-300 bg-amber-50/60 p-3 text-xs dark:border-amber-900 dark:bg-amber-950/20">
                    <div className="font-medium text-amber-800 dark:text-amber-200">
                      시스템에는 자료 매출인데 이 엑셀에 없는 건 {preview.systemOnly.length}건 — 계산서 미발행인지 확인하세요.
                    </div>
                    <ul className="mt-1 text-muted-foreground">
                      {preview.systemOnly.slice(0, 10).map((s) => (
                        <li key={s.doc_no}>
                          <span className="font-mono">{s.doc_no}</span> {s.ordered_on} {s.partner} {fmtKrw(s.total)}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </>
            ) : null}
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={pending}>
              닫기
            </Button>
            <Button type="button" onClick={runApply} disabled={pending || !preview || !file}>
              {phase === "apply" ? "반영 중..." : preview ? `${preview.rows.length}건 반영` : "반영"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
