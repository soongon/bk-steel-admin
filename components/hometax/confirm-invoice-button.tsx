"use client";

import { useState, useTransition } from "react";
import { unstable_isUnrecognizedActionError, useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { confirmHometaxInvoice } from "./actions";

/**
 * '확인 필요' 수집본 [확인 완료] — 수정세금계산서·중복 의심처럼 사람이 보고 넘기면 되는 계산서를 목록에서 뺀다.
 * 수집본은 국세청 기록 그대로 남고, 다음 엑셀 업로드에서도 다시 묻지 않는다.
 */
export function ConfirmInvoiceButton({ id, label }: { id: string; label: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function submit() {
    setError(null);
    startTransition(async () => {
      try {
        const r = await confirmHometaxInvoice(id, note);
        if (r.ok) {
          toast.success("확인 완료로 표시했습니다");
          setOpen(false);
          router.refresh();
        } else {
          setError(r.error);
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
      <Button size="xs" variant="outline" onClick={() => setOpen(true)}>
        확인 완료
      </Button>
      <Dialog
        open={open}
        onOpenChange={(o) => {
          if (!pending) setOpen(o);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>계산서 확인 완료</DialogTitle>
            <DialogDescription>
              {label} — 내용을 확인했고 따로 처리할 것이 없으면 확인 완료로 표시합니다. 이 목록에서 빠지고, 다음 엑셀 업로드에서도 다시
              묻지 않습니다. 수집본은 국세청 기록 그대로 남습니다.
            </DialogDescription>
          </DialogHeader>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">메모 (선택)</span>
            <Input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder="예: 취소 후 재발행분 — 매출 그대로" />
          </label>
          {error ? <p className="text-sm text-destructive">{error}</p> : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={pending}>
              닫기
            </Button>
            <Button onClick={submit} disabled={pending}>
              {pending ? "처리 중…" : "확인 완료"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
