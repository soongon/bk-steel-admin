"use server";

import { revalidatePath } from "next/cache";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { type Book, isValidBook } from "@/lib/book";
import { applyExcelUpload, previewExcelUpload } from "@/lib/hometax/upload";
import { canUploadHometaxExcel, HOMETAX_UPLOAD_MAX_BYTES, type UploadPreview } from "@/lib/hometax/upload-shared";

export type UploadPreviewResult = { ok: true; preview: UploadPreview } | { ok: false; error: string };
export type UploadApplyActionResult =
  | { ok: true; preview: UploadPreview; jobId: string; inserted: number; writes: number }
  | { ok: false; error: string };

type Ready = { sb: SupabaseClient; userId: string; books: Book[]; buf: Buffer; fileName: string };

/** 허용 계정·책·파일 검사. 화면에서 버튼을 숨기는 것과 별개로 서버에서도 막는다. */
async function prepare(formData: FormData): Promise<Ready | { error: string }> {
  const sb = await createClient();
  const {
    data: { user },
  } = await sb.auth.getUser();
  if (!user) return { error: "로그인이 필요합니다." };
  if (!canUploadHometaxExcel(user.email)) return { error: "엑셀 업로드 권한이 없는 계정입니다." };

  const view = String(formData.get("book") ?? "");
  const books: Book[] = view === "all" ? ["bk", "sl"] : isValidBook(view) && view !== "b" ? [view] : [];
  if (books.length === 0) return { error: "법인 또는 사업자 책에서 올려 주세요." };

  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) return { error: "엑셀 파일을 선택해 주세요." };
  if (!/\.xlsx$/i.test(file.name)) return { error: "xlsx 파일만 올릴 수 있습니다 — 팝빌에서 내려받은 엑셀을 그대로 올려 주세요." };
  if (file.size > HOMETAX_UPLOAD_MAX_BYTES) return { error: "파일이 너무 큽니다(3MB 초과) — 기간을 나눠 내려받아 주세요." };

  return { sb, userId: user.id, books, buf: Buffer.from(await file.arrayBuffer()), fileName: file.name };
}

const message = (e: unknown) => (e instanceof Error ? e.message : "처리하지 못했습니다.");

/** [미리보기] — 쓰기 없이 어떤 건이 어떻게 처리될지 돌려준다. */
export async function previewHometaxExcel(formData: FormData): Promise<UploadPreviewResult> {
  const r = await prepare(formData);
  if ("error" in r) return { ok: false, error: r.error };
  try {
    return { ok: true, preview: await previewExcelUpload(r.sb, r.books, r.buf, r.fileName) };
  } catch (e) {
    return { ok: false, error: message(e) };
  }
}

/** [반영] — 수집본 저장 + 매입·비용 생성/연결(+ 매출 대사). 작업 1건으로 기록된다. */
export async function applyHometaxExcel(formData: FormData): Promise<UploadApplyActionResult> {
  const r = await prepare(formData);
  if ("error" in r) return { ok: false, error: r.error };
  try {
    const res = await applyExcelUpload(r.sb, r.books, r.buf, r.fileName, r.userId);
    for (const b of ["all", res.preview.book]) {
      for (const p of ["hometax", "purchases", "receipts", "sales", "partners"]) revalidatePath(`/${b}/${p}`);
    }
    return { ok: true, preview: res.preview, jobId: res.jobId, inserted: res.inserted, writes: res.writes };
  } catch (e) {
    for (const b of ["all", ...r.books]) revalidatePath(`/${b}/hometax`);
    return { ok: false, error: `반영 중 실패: ${message(e)} — 수집 이력에서 실패한 작업을 확인하세요.` };
  }
}
