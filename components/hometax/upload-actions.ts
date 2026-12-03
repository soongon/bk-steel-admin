"use server";

import { revalidatePath } from "next/cache";
import { createClient as createAdminClient, type SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { type Book, isValidBook } from "@/lib/book";
import { applyExcelUpload, previewExcelUpload, rollbackUploadJob } from "@/lib/hometax/upload";
import type { HometaxDirection } from "@/lib/hometax/types";
import { canUploadHometaxExcel, HOMETAX_UPLOAD_MAX_BYTES, type UploadPreview } from "@/lib/hometax/upload-shared";

export type UploadPreviewResult = { ok: true; preview: UploadPreview } | { ok: false; error: string };
export type UploadApplyActionResult =
  | { ok: true; preview: UploadPreview; jobId: string; inserted: number; writes: number }
  | { ok: false; error: string };

type Ready = { sb: SupabaseClient; userId: string; books: Book[]; buf: Buffer; fileName: string; expect?: HometaxDirection };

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

  // 올린 화면(매출/매입) — 방향이 다른 파일을 잘못 올리는 것을 막는다.
  const dir = String(formData.get("direction") ?? "");
  const expect: HometaxDirection | undefined = dir === "sell" || dir === "buy" ? dir : undefined;

  return { sb, userId: user.id, books, buf: Buffer.from(await file.arrayBuffer()), fileName: file.name, expect };
}

const message = (e: unknown) => (e instanceof Error ? e.message : "처리하지 못했습니다.");

/** [미리보기] — 쓰기 없이 어떤 건이 어떻게 처리될지 돌려준다. */
export async function previewHometaxExcel(formData: FormData): Promise<UploadPreviewResult> {
  const r = await prepare(formData);
  if ("error" in r) return { ok: false, error: r.error };
  try {
    return { ok: true, preview: await previewExcelUpload(r.sb, r.books, r.buf, r.fileName, r.expect) };
  } catch (e) {
    return { ok: false, error: message(e) };
  }
}

/** [반영] — 수집본 저장 + 매입·비용 생성/연결(+ 매출 대사). 작업 1건으로 기록된다. */
export async function applyHometaxExcel(formData: FormData): Promise<UploadApplyActionResult> {
  const r = await prepare(formData);
  if ("error" in r) return { ok: false, error: r.error };
  try {
    const res = await applyExcelUpload(r.sb, r.books, r.buf, r.fileName, r.userId, r.expect);
    for (const b of ["all", res.preview.book]) {
      for (const p of ["purchases", "receipts", "sales", "partners"]) revalidatePath(`/${b}/${p}`);
    }
    return { ok: true, preview: res.preview, jobId: res.jobId, inserted: res.inserted, writes: res.writes };
  } catch (e) {
    for (const b of ["all", ...r.books]) for (const p of ["purchases", "sales"]) revalidatePath(`/${b}/${p}`);
    return { ok: false, error: `반영 중 실패: ${message(e)} — [홈택스 계산서] 버튼의 엑셀 업로드 이력에서 실패한 작업을 확인하세요.` };
  }
}

export type UploadRollbackActionResult = { ok: true; fileName: string | null; writes: number; kept: string[] } | { ok: false; error: string };

/**
 * [되돌리기] — 엑셀 업로드 작업 1건이 쓴 것을 전부 되돌린다. 허용 계정만.
 * 삭제(수집본·발행 기록 등)는 로그인 사용자 권한으로는 RLS 에 조용히 막히므로, 계정 확인 뒤 서비스 롤로 실행한다.
 */
export async function rollbackHometaxJob(jobId: string): Promise<UploadRollbackActionResult> {
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) return { ok: false, error: "작업 번호가 올바르지 않습니다." };
  const sb = await createClient();
  const {
    data: { user },
  } = await sb.auth.getUser();
  if (!user) return { ok: false, error: "로그인이 필요합니다." };
  if (!canUploadHometaxExcel(user.email)) return { ok: false, error: "되돌리기 권한이 없는 계정입니다." };
  const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return { ok: false, error: "서버에 SUPABASE_SERVICE_ROLE_KEY 가 설정되지 않아 되돌릴 수 없습니다 — 배포 환경변수를 확인하세요." };
  const admin = createAdminClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
  try {
    const r = await rollbackUploadJob(admin, jobId);
    for (const b of ["all", "bk", "sl"]) {
      for (const p of ["purchases", "receipts", "sales", "partners"]) revalidatePath(`/${b}/${p}`);
    }
    return { ok: true, ...r };
  } catch (e) {
    for (const b of ["all", "bk", "sl"]) for (const p of ["purchases", "sales"]) revalidatePath(`/${b}/${p}`);
    return { ok: false, error: `되돌리기 실패: ${message(e)} — 일부만 되돌려졌을 수 있습니다. 다시 눌러 이어서 되돌리세요.` };
  }
}
