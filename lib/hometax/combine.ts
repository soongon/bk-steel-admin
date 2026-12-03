/**
 * 홈택스 직접 발행 계산서 ↔ 기존 매출 연결 — 순수 계산(클라이언트·서버 공용, tests/hometax-combine.test.ts).
 * 여러 납품을 한 장으로 합쳐 발행한 계산서(합산 발행)는 금액이 같은 매출이 하나도 없어 자동으로 짝지어지지 않는다.
 *   · 업로드 판정(planReconcile): 같은 거래처의 미발행 매출이 가까이 있으면 새 매출을 만들지 않고 사람에게 묻는다(inCombineWindow).
 *   · [기존 매출에 연결](lib/hometax/link.ts): 고른 매출들에 계산서를 나눠 기록한다(planSplit).
 */

/** 합산 발행을 의심하는 범위 — 작성일 기준 이 날수 전부터(한 달 치 납품을 월말·익월 초에 발행, 늦은 발행 여유 포함). */
export const COMBINE_BACK_DAYS = 92;
/** … 작성일 뒤 이 날수까지(선발행). */
export const COMBINE_FWD_DAYS = 10;

const dayMs = 86_400_000;
const daysFrom = (a: string, b: string) => (new Date(a).getTime() - new Date(b).getTime()) / dayMs;

/** 이 매출(주문일)이 그 계산서(작성일)의 합산 발행 대상일 수 있는 범위 안인가. */
export function inCombineWindow(orderedOn: string, writeDate: string): boolean {
  const d = daysFrom(orderedOn, writeDate);
  return d >= -COMBINE_BACK_DAYS && d <= COMBINE_FWD_DAYS;
}

/**
 * 합계가 정확히 target 인 매출 묶음을 찾는다(1건 이상). 그런 묶음이 하나뿐일 때만 돌려준다 —
 * 여럿이면(같은 금액 매출이 섞임) 어느 쪽인지 알 수 없으므로 null(사람이 고른다). 후보가 너무 많아도 null.
 */
export function findExactSubset(items: ReadonlyArray<{ id: string; total: number }>, target: number, maxItems = 16): string[] | null {
  if (items.length === 0 || items.length > maxItems || target <= 0) return null;
  const sorted = [...items].sort((a, b) => b.total - a.total);
  const found: string[][] = [];
  const pick: string[] = [];
  const walk = (i: number, remain: number) => {
    if (found.length > 1) return;
    if (Math.abs(remain) < 1 && pick.length > 0) {
      found.push([...pick]);
      return;
    }
    if (i >= sorted.length || remain < 1) return;
    pick.push(sorted[i].id);
    walk(i + 1, remain - sorted[i].total);
    pick.pop();
    walk(i + 1, remain);
  };
  walk(0, target);
  return found.length === 1 ? found[0] : null;
}

/** 계산서 금액과 고른 매출 합계의 차이를 조정 라인으로 맞춰 줄 수 있는 한도 — 대조의 '금액 불일치' 기준과 같다(10% 또는 10만 원). */
export function linkTolerance(invoiceTotal: number): number {
  return Math.max(Math.abs(invoiceTotal) * 0.1, 100_000);
}

export type LinkSale = {
  id: string;
  doc_no: string;
  ordered_on: string;
  subtotal_krw: number;
  vat_krw: number;
  total_krw: number;
  settled: boolean;
};

export type SplitPlan = {
  /** 승인번호·수집본 연결을 갖고, 차액 조정 라인이 들어가는 매출 — 미수금 매출 중 가장 최근(없으면 전체 중 가장 최근). */
  primaryId: string;
  /** 계산서 − 고른 매출 합계. */
  diff: { supply: number; vat: number; total: number };
  needsAdjust: boolean;
  withinTolerance: boolean;
  /** 매출별로 기록할 발행 금액 — 합치면 계산서 금액과 같다(대표 매출이 차액을 가져간다). */
  parts: Array<{ saleId: string; supply: number; vat: number; total: number }>;
};

/** 고른 매출들에 계산서 금액을 어떻게 나눠 기록할지. sales 가 비면 null. */
export function planSplit(inv: { supply: number; vat: number; total: number }, sales: ReadonlyArray<LinkSale>): SplitPlan | null {
  if (sales.length === 0) return null;
  const latest = (list: ReadonlyArray<LinkSale>) => [...list].sort((a, b) => b.ordered_on.localeCompare(a.ordered_on) || b.doc_no.localeCompare(a.doc_no))[0];
  const open = sales.filter((s) => !s.settled);
  const primary = latest(open.length > 0 ? open : sales);
  const sum = (k: "subtotal_krw" | "vat_krw" | "total_krw") => sales.reduce((n, s) => n + Number(s[k]), 0);
  const diff = { supply: inv.supply - sum("subtotal_krw"), vat: inv.vat - sum("vat_krw"), total: inv.total - sum("total_krw") };
  return {
    primaryId: primary.id,
    diff,
    needsAdjust: diff.supply !== 0 || diff.vat !== 0,
    withinTolerance: Math.abs(diff.total) <= linkTolerance(inv.total),
    parts: sales.map((s) =>
      s.id === primary.id
        ? { saleId: s.id, supply: s.subtotal_krw + diff.supply, vat: s.vat_krw + diff.vat, total: s.total_krw + diff.total }
        : { saleId: s.id, supply: s.subtotal_krw, vat: s.vat_krw, total: s.total_krw },
    ),
  };
}
