/**
 * 홈택스 엑셀 업로드 — 클라이언트·서버 공용 상수·타입(서버 전용 모듈을 끌어오지 않는다).
 * 본 흐름은 lib/hometax/upload.ts.
 */
import type { Book } from "@/lib/book";
import type { HometaxDirection } from "./types";

/** 엑셀 업로드 버튼을 볼 수 있는 계정(소문자). 늘리려면 여기에 추가. */
export const HOMETAX_UPLOAD_EMAILS: readonly string[] = ["soongon@gmail.com"];

export function canUploadHometaxExcel(email: string | null | undefined): boolean {
  const e = (email ?? "").trim().toLowerCase();
  return e !== "" && HOMETAX_UPLOAD_EMAILS.includes(e);
}

export const HOMETAX_UPLOAD_MAX_BYTES = 3 * 1024 * 1024; // 서버 액션 상한(next.config 4mb) 안쪽

/** 케이스 → 화면 표시. auto: 반영 시 자동 처리 / review: 수집본만 쌓고 사람이 확인 / skip: 이미 처리됨 */
export type UploadCaseTone = "auto" | "review" | "skip";
export const HOMETAX_CASE_LABEL: Record<string, { label: string; tone: UploadCaseTone }> = {
  // 매입
  P_link: { label: "기존 매입 연결", tone: "auto" },
  P_nts: { label: "기존 매입 연결", tone: "auto" },
  P_group: { label: "취소·재발행 묶음", tone: "auto" },
  P_create: { label: "매입 생성", tone: "auto" },
  R_create: { label: "비용(영수증) 생성", tone: "auto" },
  K_pending: { label: "분류 대기", tone: "review" },
  // 매출
  B_popbill: { label: "발행 기록 일치", tone: "auto" },
  A_link: { label: "기존 매출 연결", tone: "auto" },
  N_missing: { label: "매출 생성", tone: "auto" },
  X_amount: { label: "금액 불일치", tone: "review" },
  E_system_only: { label: "엑셀에 없는 자료 매출", tone: "review" }, // 요약에만 나온다(행 아님)
  // 공통
  D_dup: { label: "중복 의심", tone: "review" },
  D_modify: { label: "수정분 확인", tone: "review" },
  D_deleted: { label: "지운 거래의 계산서", tone: "review" },
  S_skip: { label: "이미 처리됨", tone: "skip" },
};

export type UploadPreviewRow = {
  direction: HometaxDirection;
  case: string;
  write_date: string;
  party: string;
  total: number;
  item: string;
  note: string;
  docNo: string;
};

export type UploadPreview = {
  book: Book;
  fileName: string;
  dateRange: { from: string; to: string } | null;
  counts: { sell: number; buy: number; skipped: number };
  skipped: Array<{ rowNo: number; reason: string }>;
  sellSummary: Record<string, number>;
  buySummary: Record<string, number>;
  rows: UploadPreviewRow[];
  /** 매출 파일일 때만 — 시스템엔 자료 매출이 있는데 엑셀(홈택스)에 없는 건 */
  systemOnly: Array<{ doc_no: string; ordered_on: string; partner: string; total: number }>;
};
