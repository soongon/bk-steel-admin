/**
 * 홈택스 (세금)계산서 → hometax_invoice 행 정규화 (순수 함수 — tests/hometax-normalize.test.ts).
 * 지금은 팝빌에서 내려받은 엑셀(lib/hometax/excel.ts)만 이 함수를 쓴다(팝빌 API 수집은 2026-12-03 제거).
 * 필드명은 팝빌 HTTaxinvoice 요약·상세 형식을 따르며, 전부 optional 로 읽고 원본은 raw 에 통째로 남긴다.
 */
import type { Book } from "@/lib/book";
import type { HometaxDirection, HometaxInvoiceInsert, HometaxItem, HometaxKind, HometaxParty } from "./types";

type Rec = Record<string, unknown>;

const str = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === "" ? null : s;
};
const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
};
export const digits = (v: unknown): string => (v == null ? "" : String(v).replace(/\D/g, ""));
/**
 * 국세청 승인번호 정규화 — 하이픈 제거 + 소문자. 승인번호는 숫자만이 아니라 **16진수 문자가 섞인다**
 * (실데이터 예: 20261023-41000203-000048fb → 2026102341000203000048fb, 24자). 시스템 발행 기록과 맞출 때도 이 함수로.
 */
export const normalizeNts = (v: unknown): string => (v == null ? "" : String(v).replace(/[^0-9A-Za-z]/g, "").toLowerCase());

/** 'YYYYMMDD' | 'YYYY-MM-DD' | 'YYYYMMDDHHmmss' → 'YYYY-MM-DD'. 못 읽으면 null. */
export function toIsoDate(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  const d = s.replace(/\D/g, "");
  if (d.length < 8) return null;
  return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
}

function party(r: Rec, prefix: "invoicer" | "invoicee" | "trustee"): HometaxParty {
  return {
    biz_no: digits(r[`${prefix}CorpNum`]),
    name: str(r[`${prefix}CorpName`]),
    ceo: str(r[`${prefix}CEOName`]),
    email: str(r[`${prefix}Email`] ?? r[`${prefix}Email1`]),
    addr: str(r[`${prefix}Addr`]),
    tax_reg_id: str(r[`${prefix}TaxRegID`]),
    ...(prefix === "invoicee" ? { type: str(r.invoiceeType) } : {}),
  };
}

export function normalizeItems(detail: Rec | null | undefined): HometaxItem[] | null {
  const list = detail?.detailList;
  if (!Array.isArray(list)) return null;
  return list.map((it) => {
    const r = (it ?? {}) as Rec;
    return {
      serial: num(r.serialNum),
      date: toIsoDate(r.purchaseDT),
      name: str(r.itemName),
      spec: str(r.spec),
      qty: num(r.qty),
      unit_cost: num(r.unitCost),
      supply: num(r.supplyCost),
      tax: num(r.tax),
      remark: str(r.remark),
    };
  });
}

/**
 * 면세(계산서) 판정 — taxType '면세', 또는 invoiceType 이 숫자 코드(웹훅·상세: 101~105 과세, 201~205 수정 과세,
 * 301/303/304 면세, 401/403/404 수정 면세)면 3xx·4xx, 문자열이면 '계산서'만 있고 '세금'이 없을 때.
 */
export function kindOf(taxType: string | null, invoiceType: string | number | null): HometaxKind {
  if (taxType === "면세") return "invoice";
  if (invoiceType !== null && invoiceType !== undefined && /^\d{3}$/.test(String(invoiceType))) {
    return Number(invoiceType) >= 300 ? "invoice" : "tax_invoice";
  }
  if (typeof invoiceType === "string" && invoiceType.includes("계산서") && !invoiceType.includes("세금")) return "invoice";
  return "tax_invoice";
}

/**
 * 목록 요약(abbr) + (있으면) 상세(detail) → 저장 행. 상세가 있으면 상세 값을 우선한다.
 * 수정세금계산서: 상세 modifyCode(1~6) 또는 요약 modifyYN('Y'|true) → orig 승인번호를 가리킨다.
 */
export function normalizeInvoice(
  book: Book,
  direction: HometaxDirection,
  abbr: Rec,
  detail?: Rec | null,
  nowIso: string = new Date().toISOString(),
): HometaxInvoiceInsert | null {
  const src: Rec = { ...abbr, ...(detail ?? {}) };
  const nts = normalizeNts(src.ntsconfirmNum ?? src.ntsConfirmNum);
  const writeDate = toIsoDate(src.writeDate);
  if (nts.length !== 24 || !writeDate) return null;

  const taxType = str(src.taxType);
  const invoiceType = typeof src.invoiceType === "number" ? src.invoiceType : str(src.invoiceType);
  const modifyCodeRaw = num(src.modifyCode);
  const modifyYN = src.modifyYN === true || String(src.modifyYN ?? "").toUpperCase() === "Y";
  const modify_code = modifyCodeRaw && modifyCodeRaw > 0 ? modifyCodeRaw : modifyYN ? -1 : null; // -1 = 수정분인데 사유 미상(상세 전)
  const orig = str(src.orgNTSConfirmNum ?? src.orgNtsConfirmNum ?? src.originalNTSConfirmNum);

  const supply = num(src.supplyCostTotal) ?? 0;
  const tax = num(src.taxTotal) ?? 0;
  const total = num(src.totalAmount) ?? supply + tax;
  const items = normalizeItems(detail);

  return {
    book,
    direction,
    nts_confirm_num: nts,
    kind: kindOf(taxType, invoiceType),
    tax_type: taxType,
    issue_type: str(src.issueType),
    purpose: str(src.purposeType),
    modify_code,
    orig_nts_confirm_num: orig && normalizeNts(orig) !== nts ? normalizeNts(orig) || null : null,
    write_date: writeDate,
    issue_date: toIsoDate(src.issueDate ?? src.issueDT), // 상세·웹훅은 issueDT(yyyyMMddHHmmss)
    send_date: toIsoDate(src.sendDate),
    supplier: party(src, "invoicer"),
    invoicee: party(src, "invoicee"),
    trustee: digits(src.trusteeCorpNum) ? party(src, "trustee") : null,
    supply_amount: Math.round(supply),
    tax_amount: Math.round(tax),
    total_amount: Math.round(total),
    item_summary: str(src.itemName) ?? items?.[0]?.name ?? null,
    items,
    detail_fetched_at: detail ? nowIso : null,
    raw: { abbr, ...(detail ? { detail } : {}) },
    source: "popbill",
  };
}
