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

/**
 * 작업(hometax_collection_job) 방향 — 올린 화면이 있으면 그 방향, 없으면(스크립트) 행이 더 많은 쪽.
 * 업로드 이력은 방향으로 나눠 매출·매입 화면에 보여 주므로, 매입 파일이 매출 이력에 가지 않게 한다.
 */
export function jobDirection(rows: ReadonlyArray<{ insert: { direction: HometaxDirection } }>, expect?: HometaxDirection): HometaxDirection {
  if (expect) return expect;
  const sell = rows.filter((r) => r.insert.direction === "sell").length;
  return sell > rows.length - sell ? "sell" : "buy";
}

/** 이 시간이 지나도록 '진행'인 엑셀 작업은 서버가 끊긴 것(시간 초과 등)으로 본다 — 라우트 상한(maxDuration 120초)보다 넉넉히. */
export const HOMETAX_JOB_STALE_MS = 5 * 60 * 1000;

/** 끊긴 작업인지 — '진행' 상태로 HOMETAX_JOB_STALE_MS 넘게 남은 작업. 되돌리기를 허용한다. */
export function isStalledJob(job: { state: string; requested_at: string | null | undefined }, now: number = Date.now()): boolean {
  if (job.state !== "running" || !job.requested_at) return false;
  const t = Date.parse(job.requested_at);
  return Number.isFinite(t) && now - t > HOMETAX_JOB_STALE_MS;
}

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
  C_combine: { label: "기존 매출 확인", tone: "review" }, // 같은 거래처 미발행 매출 있음 — 합산 발행 의심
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
