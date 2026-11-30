import { notFound } from "next/navigation";
import Link from "next/link";
import { ArrowLeftIcon, FileTextIcon } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { type Book, type BookView } from "@/lib/book";
import { buttonVariants } from "@/components/ui/button";
import { BookBadge } from "@/components/admin/book-badge";
import { type StatementData } from "@/components/admin/trading-statement";
import { fetchCompanyProfile, fetchAllCompanyProfiles } from "@/lib/company-profile";
import { buildDeliveryCertData } from "@/lib/delivery-cert-builder";
import { listTradeDocs } from "@/lib/trade-docs-server";
import { TradeDocGallery, TradeDocUploadButton } from "@/components/admin/trade-docs";
import { BizCertSmsButton } from "@/components/admin/biz-cert-sms-button";
import { SaleLifecyclePanel } from "./sale-lifecycle-panel";
import { MemoLogPanel } from "@/components/admin/memo-log-panel";
import { MEMO_COLUMNS, type MemoEntry } from "@/lib/memo-log";
import { addSaleMemo, deleteSaleMemo } from "./memo-actions";
import { syncSaleDocs } from "./doc-actions";
import { mailStatusFor } from "@/lib/mail/document";
import { type BuyerPartner } from "./tax-invoice-button";
import { type SaleTaxInvoice } from "./tax-invoice-button";
import { SaleLineNameButton, type NameLine } from "./sale-line-name-button";
import { SaleEditButton } from "./sale-edit-button";
import { SaleDeleteButton } from "./sale-delete-button";
import { type SaleRow } from "../sale-form-dialog";
import { type BankAccount } from "../settle-dialog";
import { fmtKrw, fmtNum, formatBusinessNo, formatPhone } from "@/lib/format";
import { rebarSpecLabel } from "@/lib/rebar";
import { saleLineToDraft, type StoredSaleLine } from "@/lib/transaction-draft";

const STATUS_KO: Record<string, string> = {
  reserved: "주문",
  confirmed: "확정",
  delivered: "납품완료",
  settled: "수금완료",
  overdue: "연체",
  cancelled: "취소",
};

const TAX_DOC_KO: Record<string, string> = {
  tax_invoice_electronic: "전자세금계산서",
  tax_invoice_paper: "종이세금계산서",
  invoice: "계산서(면세)",
  cash_receipt: "현금영수증",
  simple_receipt: "간이영수증",
  none: "무자료",
};

/** 납품일 D-day 뱃지 — 미래(예정)/오늘/지남 시각 구분. status가 이미 완료면 null. */
function deliveryDayBadge(deliveredOn: string, status: string) {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" });
  const dDay = Math.round(
    (new Date(deliveredOn).getTime() - new Date(today).getTime()) / 86_400_000,
  );
  if (dDay > 0) {
    return {
      label: `D-${dDay}`,
      className:
        "bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300",
    };
  }
  if (dDay === 0) {
    return {
      label: "D-0",
      className: "bg-blue-100 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300",
    };
  }
  // 과거 — status가 delivered/settled면 이미 status 뱃지에서 표현되므로 생략
  if (status === "delivered" || status === "settled") return null;
  return {
    label: `D+${Math.abs(dDay)} 지남`,
    className: "bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-300",
  };
}

/**
 * settled_on / payment_due_on 으로 수금 상태 derive (KST 기준).
 * status='settled'(수금완료) / 'overdue'(연체) 인 경우엔 status 뱃지가 이미 같은 의미를
 * 보여주므로 중복 방지 위해 null 반환.
 */
function paymentBadge(status: string, settledOn: string | null, dueOn: string | null, received = 0, total = 0) {
  if (status === "settled" || status === "overdue") return null;
  if (settledOn) {
    return {
      label: "수금완료",
      className:
        "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300",
    };
  }
  // 지운 매출에서 옮겨 온 입금이 이미 합계를 채움 — 납품완료 처리하면 바로 수금완료된다.
  if (received > 0 && received >= total) {
    return {
      label: "입금 완료",
      className:
        "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300",
    };
  }
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" });
  if (dueOn && dueOn < today) {
    return {
      label: "수금연체",
      className: "bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-300",
    };
  }
  if (dueOn) {
    return {
      label: "수금예정",
      className:
        "bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300",
    };
  }
  return null;
}

export default async function SaleDetailPage({
  params,
}: {
  params: Promise<{ book: string; id: string }>;
}) {
  const { book: bookParam, id } = await params;
  const supabase = await createClient();

  const { data: sale, error } = await supabase
    .from("sale")
    .select(
      `
      id, book, doc_no, ordered_on, delivered_on, status,
      subtotal_krw, vat_krw, total_krw, vat_rate, site_name, site_id, partner_id, is_documented,
      tax_doc_type, tax_doc_no, payment_due_on, settled_on, notes, delivery_cert_id, origin, origin_ref,
      statement_sent_on, tax_invoice_issued_on, source_quote_id,
      partner:partner(id, code, name, business_no, representative, address, phone, fax, business_type, business_item, email, email2),
      site:site(id, code, name),
      receive_bank_account_id, receive_bank:bank_account!sale_receive_bank_account_id_fkey(code, bank_name),
      sale_line(
        id, qty, unit, unit_price_krw, weight_kg, theoretical_weight_kg, line_subtotal_krw, notes, display_name, spec_text,
        item:item(id, name, code, rebar_spec_code, rebar_grade_code, length_m, category, bars_per_tonne)
      )
    `,
    )
    .eq("id", id)
    .is("deleted_at", null)
    .maybeSingle();

  if (error || !sale) notFound();

  const book = sale.book as Book;
  // 견적 출처(수주 전환) — source_quote_id 있으면 견적 doc_no 역참조해 링크 표기.
  let sourceQuote: { id: string; doc_no: string } | null = null;
  if ((sale as any).source_quote_id) {
    const { data: sq } = await supabase
      .from("quote")
      .select("id, doc_no")
      .eq("id", (sale as any).source_quote_id)
      .maybeSingle();
    sourceQuote = sq;
  }
  const partner = sale.partner as any;
  const site = (sale as any).site as { id: string; code: string; name: string } | null;
  const lines = (sale.sale_line ?? []) as any[];
  const receiveBank = (sale as any).receive_bank as { code: string; bank_name: string } | null;

  // 공급자(우리) 회사 정보 fetch
  const company = await fetchCompanyProfile(supabase, book);

  // 수금 통장 (매출 책) — 라이프사이클 패널 수금 단계용
  const { data: bankAccounts } = await supabase
    .from("bank_account")
    .select("id, code, bank_name, book, kind")
    .eq("book", book)
    .is("deleted_at", null)
    .eq("is_active", true)
    .order("is_primary", { ascending: false });

  // 사진(0099, 서명 URL) + 올릴 권한(그 책 staff 이상) + 메모 기록(0080, 시간순) + 지금 사용자(본인 메모·사진만 삭제 버튼) — 동시에.
  // 사용자는 getClaims(JWT 확인) — getUser 는 Auth 서버 왕복이 끝날 때까지 같은 클라이언트의 다른 쿼리를 붙잡는다.
  // 삭제 버튼은 그 책 소유자(owner)에게만(0105).
  const [docs, { data: canWriteDocs }, { data: canDelete }, { data: memosData }, { data: claimsData }] = await Promise.all([
    listTradeDocs(supabase, "sale", id),
    supabase.rpc("current_user_has_book_role", { p_book: book, p_min_role: "staff" }),
    supabase.rpc("current_user_has_book_role", { p_book: book, p_min_role: "owner" }),
    supabase
      .from("sale_memo")
      .select(MEMO_COLUMNS)
      .eq("sale_id", id)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true }),
    supabase.auth.getClaims(),
  ]);
  const memos = (memosData ?? []) as MemoEntry[];

  // 활성 세금계산서(미취소) — 라이프사이클 계산서 단계 실상태 표시용
  const { data: taxInvoiceRow } = await supabase
    .from("tax_invoice")
    .select("state, nts_confirm_num, provider, write_date, remark, purpose, buyer, supply_krw, total_krw")
    .eq("sale_id", id)
    .is("deleted_at", null)
    .neq("state", "cancelled")
    .maybeSingle();
  const taxInvoice = (taxInvoiceRow ?? null) as SaleTaxInvoice | null;

  // 입금 내역(통장 입금, 양수) — 지운 매출에서 옮겨 온 수금이 있거나 입금 합이 합계와 다를 때만 보여 준다.
  const { data: depositData } = await supabase
    .from("bank_transaction")
    .select("id, txn_on, amount_krw, notes, bank_account:bank_account!bank_transaction_bank_account_id_fkey(code, bank_name)")
    .eq("sale_id", id)
    .is("deleted_at", null)
    .gt("amount_krw", 0)
    .order("txn_on", { ascending: true })
    .order("created_at", { ascending: true });
  const deposits = (depositData ?? []) as unknown as Array<{
    id: string;
    txn_on: string;
    amount_krw: number;
    notes: string | null;
    bank_account: { code: string; bank_name: string } | null;
  }>;
  const receivedKrw = deposits.reduce((a, d) => a + Number(d.amount_krw), 0);
  const showDeposits =
    deposits.length > 1 ||
    (deposits.length > 0 && (receivedKrw !== Number(sale.total_krw) || sale.status !== "settled"));

  // 납품확인서 양식 데이터 — site_id 가 있을 때만 누적 빌드 (동일 (book, partner, site) 의 모든 매출)
  const certFormData =
    sale.site_id && sale.partner_id
      ? await buildDeliveryCertData(supabase, book, sale.partner_id, sale.site_id)
      : null;
  const cert = certFormData?.cert ?? null;

  // StatementData 구성
  const statementData: StatementData = {
    doc_no: sale.doc_no,
    ordered_on: sale.ordered_on,
    tax_doc_no: sale.tax_doc_no ?? null,
    partner: {
      name: partner?.name ?? "",
      business_no: partner?.business_no ?? null,
      representative: partner?.representative ?? null,
      address: partner?.address ?? null,
      phone: partner?.phone ?? null,
      fax: partner?.fax ?? null,
      business_type: partner?.business_type ?? null,
      business_item: partner?.business_item ?? null,
      email: partner?.email ?? null,
      email2: partner?.email2 ?? null,
    },
    site_name: sale.site_name,
    is_documented: sale.is_documented,
    lines: lines.map((line) => {
      const item = line.item;
      let spec = "";
      if (item?.category === "rebar" && item?.rebar_spec_code) {
        spec = rebarSpecLabel(item);
      } else if (line.spec_text) {
        spec = String(line.spec_text); // 철제 직접입력 규격
      }
      const subtotal = Number(line.line_subtotal_krw ?? line.qty * line.unit_price_krw);
      const vatRate = Number(sale.vat_rate ?? 10);
      const vat = sale.is_documented ? Math.round((subtotal * vatRate) / 100) : 0;
      // 철근(이론중량 청구)은 입력 단가(원/kg)를 그대로 표기 — 명세표 수량 셀에 중량(kg)을 병기해
      // 단가(원/kg)×중량=공급가 정합을 보인다. 비철근(톤·EA)은 입력단위당으로 환산(수량×단가=공급가).
      const q = Number(line.qty);
      const isRebar = item?.category === "rebar" && !!item?.rebar_spec_code;
      const unitLabel =
        line.unit === "ton" ? "톤" : line.unit === "kg" ? "kg" : line.unit === "ea" ? "EA" : line.unit;
      return {
        item_name: line.display_name?.trim() || item?.name || "—",
        spec,
        is_rebar: isRebar,
        qty: q,
        unit: unitLabel,
        unit_price_krw:
          Number(line.unit_price_krw) === 0
            ? 0 // 금액 직접입력(단가 미입력) → 명세표에 '-'
            : isRebar
              ? Number(line.unit_price_krw)
              : q > 0
                ? Math.round(subtotal / q)
                : Number(line.unit_price_krw),
        subtotal_krw: subtotal,
        vat_krw: vat,
        weight_kg: line.theoretical_weight_kg ?? line.weight_kg,
        note: line.notes ?? undefined,
        display_name: (line.display_name ?? null) as string | null,
      };
    }),
    subtotal_krw: Number(sale.subtotal_krw),
    vat_krw: Number(sale.vat_krw),
    total_krw: Number(sale.total_krw),
    notes: sale.notes,
  };

  // 거래명세표 품목명 라벨(보통 '철근') 수정용 — 철근 라인은 명세표에서 한 줄로 묶여 표기된다.
  const nameLines: NameLine[] = lines.map((line) => {
    const item = line.item;
    const isRebar = item?.category === "rebar" && !!item?.rebar_spec_code;
    return {
      id: line.id as string,
      isRebar,
      defaultName: isRebar ? "철근" : (item?.name ?? "—"),
      currentName: (line.display_name ?? null) as string | null,
    };
  });

  // 헤더 수정 다이얼로그(SaleFormDialog 편집 모드)용 폼 데이터 + SaleRow 매핑
  const [editPartnersRes, editItemsRes, editRebarRes, editSitesRes, editCompanies] = await Promise.all([
    supabase
      .from("partner")
      .select("id, code, name, business_no, representative, address, phone, fax, business_type, business_item, email, email2")
      .is("deleted_at", null)
      .eq("is_active", true)
      .order("name"),
    supabase
      .from("item")
      .select("id, code, name, category, rebar_spec_code, rebar_grade_code, length_m, bars_per_tonne")
      .is("deleted_at", null)
      .eq("is_active", true)
      .order("name"),
    supabase.from("rebar_spec").select("spec_code, unit_weight_kg_per_m, standard_length_m").order("display_order"),
    supabase.from("site").select("id, name").is("deleted_at", null).eq("is_active", true).order("name"),
    fetchAllCompanyProfiles(supabase),
  ]);
  const saleRow: SaleRow = {
    id: sale.id,
    book,
    doc_no: sale.doc_no,
    partner_id: sale.partner_id,
    site_id: sale.site_id,
    site_name: site?.name ?? sale.site_name,
    ordered_on: sale.ordered_on,
    delivered_on: sale.delivered_on,
    status: sale.status,
    is_documented: sale.is_documented,
    tax_doc_type: sale.tax_doc_type,
    payment_due_on: sale.payment_due_on,
    notes: sale.notes,
    // 라인 편집(0089) — 기존 라인 프리필 + 합계 고정 여부(활성 발행 기록).
    lines: lines.map((l) => saleLineToDraft(editItemsRes.data ?? [], editRebarRes.data ?? [], l as StoredSaleLine)),
    subtotal_krw: Number(sale.subtotal_krw),
    total_krw: Number(sale.total_krw),
    statement_sent_on: (sale as { statement_sent_on: string | null }).statement_sent_on ?? null,
    origin: sale.origin ?? null,
    invoice: taxInvoiceRow
      ? {
          supply_krw: Number((taxInvoiceRow as { supply_krw?: number | string | null }).supply_krw ?? sale.subtotal_krw),
          total_krw: Number((taxInvoiceRow as { total_krw?: number | string | null }).total_krw ?? sale.total_krw),
          nts_confirm_num: taxInvoiceRow.nts_confirm_num ?? null,
          provider: (taxInvoiceRow as { provider?: string | null }).provider ?? null,
        }
      : null,
  };

  return (
    <div className="flex flex-1 flex-col gap-4 p-6">
      {/* 액션 바 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Link
            href={`/${bookParam}/sales`}
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            <ArrowLeftIcon className="size-4" />
            목록
          </Link>
          <span className="ml-1 font-mono text-sm font-medium">{sale.doc_no}</span>
          <BookBadge book={book} />
          <span className="inline-flex h-5 items-center rounded-full bg-muted px-2 text-xs">
            {STATUS_KO[sale.status] ?? sale.status}
          </span>
          {(() => {
            const pay = paymentBadge(sale.status, sale.settled_on, sale.payment_due_on, receivedKrw, Number(sale.total_krw));
            return pay ? (
              <span className={`inline-flex h-5 items-center rounded-full px-2 text-xs ${pay.className}`}>
                {pay.label}
              </span>
            ) : null;
          })()}
          {!sale.is_documented ? (
            <span className="inline-flex h-5 items-center rounded-full bg-amber-100 px-2 text-xs text-amber-700 dark:bg-amber-950/50 dark:text-amber-300">
              무자료
            </span>
          ) : null}
          {sale.origin === "hometax" ? (
            <span
              className="inline-flex h-5 items-center gap-1 rounded-full bg-orange-100 px-2 text-xs text-orange-700 dark:bg-orange-950/40 dark:text-orange-300"
              title={`홈택스 직접 발행 계산서로 자동 생성${sale.origin_ref ? ` · 승인 ${sale.origin_ref}` : ""} — 품목·중량·현장은 수정에서 채우세요`}
            >
              <span className="size-1.5 rounded-full bg-orange-500" /> 홈택스 생성
            </span>
          ) : null}
          {sourceQuote ? (
            <Link
              href={`/${book}/quotes/${sourceQuote.id}`}
              className="inline-flex h-5 items-center gap-1 rounded-full bg-blue-50 px-2 text-xs text-blue-700 hover:bg-blue-100 dark:bg-blue-950/40 dark:text-blue-300"
              title="이 매출의 견적 출처"
            >
              <FileTextIcon className="size-3" /> 견적 {sourceQuote.doc_no}
            </Link>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          {canWriteDocs === true ? <BizCertSmsButton parent="sale" parentId={sale.id} view={bookParam as BookView} certUrl={company?.biz_cert_url ?? null} companyName={company?.name ?? "신라철강"} defaultPhone={partner?.phone ?? null} /> : null}
          {canWriteDocs === true ? <TradeDocUploadButton parentId={sale.id} count={docs?.length ?? 0} loadError={docs === null} syncAction={syncSaleDocs} /> : null}
          <SaleEditButton
            sale={saleRow}
            view={book}
            partners={editPartnersRes.data ?? []}
            items={editItemsRes.data ?? []}
            rebarSpecs={editRebarRes.data ?? []}
            sites={editSitesRes.data ?? []}
            companies={editCompanies}
          />
          {canDelete === true ? <SaleDeleteButton saleId={sale.id} docNo={sale.doc_no} listHref={`/${bookParam}/sales`} /> : null}
        </div>
      </div>

      {/* 거래 라이프사이클 (주문→납품→명세표→계산서→수금→확인서) */}
      <SaleLifecyclePanel
        sale={{
          id: sale.id,
          doc_no: sale.doc_no,
          book,
          status: sale.status,
          ordered_on: sale.ordered_on,
          delivered_on: sale.delivered_on,
          settled_on: sale.settled_on,
          payment_due_on: sale.payment_due_on,
          delivery_cert_id: sale.delivery_cert_id,
          statement_sent_on: (sale as { statement_sent_on: string | null }).statement_sent_on ?? null,
          tax_invoice_issued_on: (sale as { tax_invoice_issued_on: string | null }).tax_invoice_issued_on ?? null,
          is_documented: sale.is_documented,
          tax_doc_type: sale.tax_doc_type,
          total_krw: Number(sale.total_krw),
          partner_id: sale.partner_id,
          site_id: sale.site_id,
        }}
        bankAccounts={(bankAccounts ?? []) as BankAccount[]}
        company={company}
        statementData={statementData}
        cert={cert}
        certFormData={certFormData}
        taxInvoice={taxInvoice}
        partners={(editPartnersRes.data ?? []) as BuyerPartner[]}
        mailStatus={mailStatusFor(book, company)}
      />

      {/* 정보 카드 그리드 */}
      <section className="grid gap-4 md:grid-cols-3">
        <InfoCard label="거래처">
          <div className="text-base font-semibold">{partner?.name ?? "—"}</div>
          <dl className="mt-2 space-y-1 text-xs">
            {partner?.business_no ? <Row k="사업자" v={formatBusinessNo(partner.business_no)} /> : null}
            {partner?.representative ? <Row k="대표" v={partner.representative} /> : null}
            {partner?.phone ? <Row k="연락처" v={formatPhone(partner.phone)} /> : null}
            {partner?.address ? <Row k="주소" v={partner.address} /> : null}
            <Row
              k="현장"
              v={
                site?.id ? (
                  <Link href={`/${bookParam}/sites/${site.id}`} className="hover:underline">
                    {site.name}
                    <span className="ml-1 font-mono text-[10px] text-muted-foreground">{site.code}</span>
                  </Link>
                ) : (
                  (sale.site_name ?? "—")
                )
              }
            />
          </dl>
        </InfoCard>

        <InfoCard label="거래·일정">
          <dl className="space-y-1.5 text-xs">
            <Row k="주문일" v={<span className="font-mono">{sale.ordered_on}</span>} />
            <Row
              k="납품일"
              v={
                sale.delivered_on ? (
                  <span className="inline-flex items-center gap-1.5">
                    <span className="font-mono">{sale.delivered_on}</span>
                    {(() => {
                      const d = deliveryDayBadge(sale.delivered_on, sale.status);
                      return d ? (
                        <span className={`inline-flex h-4 items-center rounded px-1 text-[10px] font-medium ${d.className}`}>
                          {d.label}
                        </span>
                      ) : null;
                    })()}
                  </span>
                ) : (
                  <span className="text-muted-foreground">미정</span>
                )
              }
            />
            {sale.payment_due_on ? <Row k="수금예정" v={<span className="font-mono">{sale.payment_due_on}</span>} /> : null}
            {sale.settled_on ? <Row k="수금완료" v={<span className="font-mono">{sale.settled_on}</span>} /> : null}
            <Row
              k="자료"
              v={`${TAX_DOC_KO[sale.tax_doc_type] ?? sale.tax_doc_type}${sale.tax_doc_no ? ` · ${sale.tax_doc_no}` : ""}`}
            />
            {receiveBank ? <Row k="입금통장" v={`${receiveBank.code} · ${receiveBank.bank_name}`} /> : null}
          </dl>
        </InfoCard>

        <InfoCard label="금액">
          <dl className="space-y-1.5 text-sm">
            <div className="flex justify-between">
              <dt className="text-muted-foreground">공급가</dt>
              <dd className="tabular-nums">{fmtKrw(Number(sale.subtotal_krw))}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-muted-foreground">부가세</dt>
              <dd className="tabular-nums">{fmtKrw(Number(sale.vat_krw))}</dd>
            </div>
            <div className="flex justify-between border-t pt-1.5 text-base font-semibold">
              <dt>합계</dt>
              <dd className="tabular-nums">{fmtKrw(Number(sale.total_krw))}</dd>
            </div>
          </dl>
        </InfoCard>
      </section>

      {/* 입금 내역 — 합치기·다시 만들기로 옮겨 온 수금이 있을 때 */}
      {showDeposits ? (
        <section className="overflow-hidden rounded-lg border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-sm">
            <span className="font-medium">입금 내역 ({deposits.length}건)</span>
            <span className="text-xs text-muted-foreground tabular-nums">
              입금 {fmtKrw(receivedKrw)} / 합계 {fmtKrw(Number(sale.total_krw))}
              {receivedKrw < Number(sale.total_krw) ? (
                <span className="text-amber-700 dark:text-amber-400"> · 남은 미수 {fmtKrw(Number(sale.total_krw) - receivedKrw)}</span>
              ) : receivedKrw > Number(sale.total_krw) ? (
                <span className="text-destructive"> · 초과 입금 {fmtKrw(receivedKrw - Number(sale.total_krw))}</span>
              ) : null}
            </span>
          </div>
          <ul className="divide-y text-sm">
            {deposits.map((d) => (
              <li key={d.id} className="flex items-center gap-3 px-4 py-2">
                <span className="font-mono text-xs">{d.txn_on}</span>
                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={d.notes ?? undefined}>
                  {d.bank_account ? `${d.bank_account.code} · ${d.bank_account.bank_name}` : "—"}
                  {d.notes ? ` · ${d.notes}` : ""}
                </span>
                <span className="tabular-nums">{fmtKrw(Number(d.amount_krw))}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {/* 품목 테이블 (멀티라인) */}
      <section className="overflow-hidden rounded-lg border bg-card">
        <div className="flex items-center justify-between border-b px-4 py-2">
          <span className="text-sm font-medium">품목 ({statementData.lines.length}건)</span>
          {sale.status !== "cancelled" ? (
            <SaleLineNameButton saleId={sale.id} lines={nameLines} />
          ) : null}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-xs text-muted-foreground">
              <tr className="border-b">
                <th className="px-4 py-2 text-left font-medium">품목</th>
                <th className="px-2 py-2 text-left font-medium">규격</th>
                <th className="px-2 py-2 text-right font-medium">수량</th>
                <th className="px-2 py-2 text-right font-medium">단가</th>
                <th className="px-2 py-2 text-right font-medium">공급가</th>
                <th className="px-2 py-2 text-right font-medium">세액</th>
                <th className="px-4 py-2 text-right font-medium">중량</th>
              </tr>
            </thead>
            <tbody>
              {statementData.lines.map((l, i) => (
                <tr key={i} className="border-b last:border-0">
                  <td className="px-4 py-2 font-medium">{l.item_name}</td>
                  <td className="px-2 py-2 text-xs text-muted-foreground">{l.spec}</td>
                  <td className="px-2 py-2 text-right tabular-nums">
                    {l.qty.toLocaleString()} {l.unit}
                  </td>
                  <td className="px-2 py-2 text-right tabular-nums">
                    {l.unit_price_krw > 0 ? fmtKrw(l.unit_price_krw) : "-"}
                  </td>
                  <td className="px-2 py-2 text-right tabular-nums">{fmtKrw(l.subtotal_krw)}</td>
                  <td className="px-2 py-2 text-right tabular-nums text-muted-foreground">{fmtKrw(l.vat_krw)}</td>
                  <td className="px-4 py-2 text-right text-xs tabular-nums text-muted-foreground">
                    {l.weight_kg ? `${fmtNum(l.weight_kg)}kg` : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t bg-muted/30 font-medium">
                <td className="px-4 py-2" colSpan={4}>합계</td>
                <td className="px-2 py-2 text-right tabular-nums">{fmtKrw(Number(sale.subtotal_krw))}</td>
                <td className="px-2 py-2 text-right tabular-nums">{fmtKrw(Number(sale.vat_krw))}</td>
                <td className="px-4 py-2 text-right tabular-nums">{fmtKrw(Number(sale.total_krw))}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </section>

      {/* 메모 — 등록 메모(sale.notes) + 시간순 기록(sale_memo), 바로 추가 */}
      <MemoLogPanel
        parentId={sale.id}
        registeredNote={sale.notes}
        registeredLabel="매출 등록·수정에서 쓴 메모"
        memos={memos}
        currentUserId={claimsData?.claims.sub ?? null}
        addMemoAction={addSaleMemo}
        deleteMemoAction={deleteSaleMemo}
      />

      {/* 사진(0099) — 있을 때만, 메모 아래. 올리기는 머리의 [사진 올리기] */}
      {docs === null || docs.length > 0 ? (
        <TradeDocGallery
          parentId={sale.id}
          docs={docs ?? []}
          loadError={docs === null}
          currentUserId={claimsData?.claims.sub ?? null}
          canWrite={canWriteDocs === true}
          syncAction={syncSaleDocs}
        />
      ) : null}
    </div>
  );
}

function InfoCard({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border bg-card p-4">
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <div className="mt-2">{children}</div>
    </div>
  );
}

function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="flex gap-2">
      <dt className="w-14 shrink-0 text-muted-foreground">{k}</dt>
      <dd className="min-w-0 flex-1">{v}</dd>
    </div>
  );
}
