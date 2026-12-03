"use client";

import { useState, useTransition } from "react";
import { unstable_isUnrecognizedActionError, useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { rollbackHometaxJob } from "./upload-actions";

/**
 * 수집 이력의 엑셀 업로드 작업 [되돌리기] — 그 업로드가 만든 수집본·매입·영수증·매출·발행 기록·메모·거래처를 지우고 연결을 이전 상태로 돌린다.
 * 그 뒤 결제가 붙었거나 지운 거래에 연결된 것은 남긴다(결과에 표시). 허용 계정에게만 렌더된다(page.tsx).
 */
export function RollbackJobButton({ jobId, label }: { jobId: string; label: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [kept, setKept] = useState<string[] | null>(null);
  const [pending, start] = useTransition();

  function run() {
    setError(null);
    start(async () => {
      try {
        const r = await rollbackHometaxJob(jobId);
        if (!r.ok) {
          setError(r.error);
          router.refresh();
          return;
        }
        router.refresh();
        if (r.kept.length > 0) {
          // 남긴 것이 있으면 닫지 않고 보여 준다.
          setKept(r.kept);
          toast.success(`되돌리기 완료 — 남긴 것 ${r.kept.length}건`, { duration: 8000 });
        } else {
          toast.success(`되돌리기 완료 — 쓰기 ${r.writes}건을 되돌렸습니다.`, { duration: 8000 });
          setOpen(false);
        }
      } catch (e) {
        setError(
          unstable_isUnrecognizedActionError(e)
            ? "새 버전이 배포됐습니다 — 새로고침한 뒤 다시 해 주세요."
            : "요청이 실패했습니다 — 연결을 확인하고 다시 해 주세요.",
        );
      }
    });
  }

  return (
    <>
      <Button size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={() => setOpen(true)}>
        되돌리기
      </Button>
      <Dialog
        open={open}
        onOpenChange={(o) => {
          if (pending) return;
          setOpen(o);
          if (!o) {
            setError(null);
            setKept(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{kept ? "되돌리기 완료" : "이 엑셀 업로드를 되돌릴까요?"}</DialogTitle>
            <DialogDescription>{label}</DialogDescription>
          </DialogHeader>
          {kept ? (
            <div className="flex flex-col gap-2 text-sm">
              <p>아래 {kept.length}건은 그 뒤 결제·삭제·다른 작업으로 바뀌어 남겼습니다. 필요하면 해당 화면에서 직접 정리하세요.</p>
              <ul className="max-h-60 list-disc overflow-auto rounded-md border bg-muted/40 py-2 pr-3 pl-6 text-xs text-muted-foreground">
                {kept.map((k, i) => (
                  <li key={i}>{k}</li>
                ))}
              </ul>
            </div>
          ) : (
            <div className="flex flex-col gap-2 text-sm">
              <p>이 업로드가 만든 것을 지우고, 바꾼 것을 이전 상태로 돌립니다.</p>
              <ul className="list-disc pl-5 text-xs text-muted-foreground">
                <li>새로 저장한 수집본, 자동 생성한 매입·영수증·매출·거래처, 발행 기록·메모를 삭제합니다.</li>
                <li>기존 매입·매출에 건 연결과 채운 사업자번호는 이전 값으로 돌립니다.</li>
                <li>그 뒤 결제가 붙었거나 지운 거래에 연결된 것은 건드리지 않고 남깁니다.</li>
                <li>업로드 뒤에 [분류] 버튼으로 따로 만든 매입·영수증은 이 작업에 포함되지 않아 남습니다.</li>
              </ul>
              {error ? <p className="text-sm text-destructive">{error}</p> : null}
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={pending}>
              닫기
            </Button>
            {kept ? null : (
              <Button type="button" variant="destructive" onClick={run} disabled={pending}>
                {pending ? "되돌리는 중..." : "되돌리기"}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
