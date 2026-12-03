"use client";

import { useState, type ReactNode } from "react";
import { ReceiptTextIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/**
 * [홈택스 계산서] — 매출·매입 목록 머리의 버튼. 누르면 확인 필요한 수집본·엑셀 업로드 이력(HometaxPanel 이 서버에서 그린 내용)을 창으로 연다.
 * count 는 사람이 처리할 건수(확인 필요 + 정리 필요) — 있으면 배지로 알린다. 안의 버튼들이 처리 뒤 새로고침해도 창은 열린 채로 남는다.
 */
export function HometaxPanelButton({ dirLabel, count, children }: { dirLabel: string; count: number; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)} title={`홈택스 ${dirLabel} 계산서 — 확인 필요·엑셀 업로드 이력`}>
        <ReceiptTextIcon className="size-4" /> 홈택스 계산서
        {count > 0 ? (
          <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-medium text-white tabular-nums">
            {count}
          </span>
        ) : null}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>홈택스 {dirLabel} 계산서</DialogTitle>
            <DialogDescription>확인이 필요한 계산서와 엑셀 업로드 이력입니다.</DialogDescription>
          </DialogHeader>
          {children}
        </DialogContent>
      </Dialog>
    </>
  );
}
