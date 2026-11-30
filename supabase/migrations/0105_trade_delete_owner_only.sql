-- ============================================================
-- 0105_trade_delete_owner_only.sql
-- 매출·매입 삭제를 그 책 소유자(owner)만 — 관리자(manager)는 나머지 권한은 그대로, 삭제만 못 한다.
--
--   1) delete_sale(0094)·delete_purchase(0095) — 권한 검사만 manager → owner. 나머지 본문은 그대로.
--      삭제는 가드 트리거(sale_guard_update·purchase_guard_soft_delete) 때문에 이 두 함수로만 되므로 여기만 바꾸면 된다.
--      지운 거래의 계산서 정리(close_deleted_*_invoice)는 삭제가 아니라 뒷정리라 manager 그대로.
--   2) user_book_role 쓰기 — owner 만(0028 은 owner·manager). manager 가 API 로 자기 역할을 owner 로 올리면
--      1) 이 의미가 없어진다. 역할 관리 화면은 없다(DB 직접).
-- ============================================================

-- ------------------------------------------------------------
-- 1) 매출 삭제 — owner 만
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION delete_sale(
  p_sale_id        uuid,
  p_payment        text DEFAULT NULL,  -- 수금 기록: 'move'(대상 매출로 옮김) | 'void'(수금 기록 지움)
  p_target_sale_id uuid DEFAULT NULL,  -- 대상 매출(합친·새로 만든 매출, 같은 책)
  p_invoice        text DEFAULT NULL,  -- 발행된 계산서: 'move'(대상 매출로 옮김) | 'keep'(국세청 기록으로 남김)
  p_reason         text DEFAULT NULL,
  p_nts            text DEFAULT NULL   -- 시스템 밖 발행분을 남길 때 국세청 승인번호(알면)
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sale        sale%ROWTYPE;
  v_target      sale%ROWTYPE;
  v_inv         tax_invoice%ROWTYPE;
  v_partner     partner%ROWTYPE;
  v_has_inv     boolean := false;
  v_ext         boolean := false;   -- 시스템 밖 발행(발행 완료 표시만 있고 기록 없음)
  v_has_target  boolean := p_target_sale_id IS NOT NULL;
  v_today       text := to_char(now() AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD');
  v_reason      text := left(NULLIF(btrim(COALESCE(p_reason, '')), ''), 300);
  v_nts         text := NULLIF(lower(regexp_replace(COALESCE(p_nts, ''), '[^0-9A-Za-z]', '', 'g')), '');
  v_dep_count   integer := 0;
  v_dep_sum     numeric := 0;
  v_received    numeric := 0;
  v_excess      numeric := 0;
  v_last_on     date;
  v_last_acct   uuid;
  v_target_settled boolean := false;
  v_inv_result  text := 'none';
  v_inv_label   text;
  v_ht_moved    integer := 0;
  v_ht_released integer := 0;
  v_alloc       integer := 0;
  v_detached    integer := 0;
  v_quote_reset boolean := false;
  v_pay_text    text;
  v_inv_text    text;
  v_inv_supply  numeric;
  v_inv_vat     numeric;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION '로그인이 필요합니다';
  END IF;
  IF p_payment IS NOT NULL AND p_payment NOT IN ('move', 'void') THEN
    RAISE EXCEPTION '수금 기록 처리 방법이 올바르지 않습니다';
  END IF;
  IF p_invoice IS NOT NULL AND p_invoice NOT IN ('move', 'keep') THEN
    RAISE EXCEPTION '계산서 처리 방법이 올바르지 않습니다';
  END IF;
  IF p_target_sale_id = p_sale_id THEN
    RAISE EXCEPTION '지우는 매출 자신을 대상으로 고를 수 없습니다';
  END IF;
  IF v_nts IS NOT NULL AND v_nts !~ '^[0-9a-z]{24}$' THEN
    RAISE EXCEPTION '국세청 승인번호는 영문·숫자 24자리입니다(하이픈은 빼도 됩니다)';
  END IF;

  -- 지울 매출·대상 매출을 id 순서로 잠근다 — 수금·라인 교체·다른 삭제와 동시에 돌아도 꼬이지 않게.
  PERFORM 1 FROM sale WHERE id IN (p_sale_id, p_target_sale_id) ORDER BY id FOR UPDATE;

  SELECT * INTO v_sale FROM sale WHERE id = p_sale_id AND deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION '매출을 찾을 수 없습니다(이미 삭제됐을 수 있습니다)';
  END IF;
  IF NOT current_user_has_book_role(v_sale.book, 'owner') THEN
    RAISE EXCEPTION '매출 삭제는 소유자(owner)만 할 수 있습니다';
  END IF;
  IF v_sale.sale_subtype <> 'external' OR v_sale.transfer_id IS NOT NULL THEN
    RAISE EXCEPTION '책 간 이관 매출은 매출 삭제로 지울 수 없습니다(이관 취소로 처리)';
  END IF;
  IF EXISTS (SELECT 1 FROM promissory_note WHERE sale_id = p_sale_id AND deleted_at IS NULL) THEN
    RAISE EXCEPTION '어음이 연결된 매출은 삭제할 수 없습니다(어음 연결을 먼저 정리하세요)';
  END IF;

  IF v_has_target THEN
    SELECT * INTO v_target FROM sale WHERE id = p_target_sale_id AND deleted_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION '대상 매출을 찾을 수 없습니다';
    END IF;
    IF v_target.book <> v_sale.book THEN
      RAISE EXCEPTION '다른 책의 매출로는 옮길 수 없습니다(3축 분리)';
    END IF;
    IF v_target.status = 'cancelled' THEN
      RAISE EXCEPTION '취소된 매출은 대상으로 고를 수 없습니다';
    END IF;
    IF v_target.sale_subtype <> 'external' OR v_target.transfer_id IS NOT NULL THEN
      RAISE EXCEPTION '책 간 이관 매출은 대상으로 고를 수 없습니다';
    END IF;
  END IF;

  -- 1-1) 수금 기록 — 이 매출의 입금(같은 책, 매입·영수증 겸용 아님).
  SELECT count(*), COALESCE(sum(amount_krw), 0) INTO v_dep_count, v_dep_sum
  FROM bank_transaction
  WHERE sale_id = p_sale_id AND deleted_at IS NULL AND amount_krw > 0
    AND purchase_id IS NULL AND receipt_id IS NULL AND book = v_sale.book;

  IF v_dep_count > 0 THEN
    IF p_payment IS NULL THEN
      RAISE EXCEPTION '수금 기록(입금 %건, %원)을 어떻게 할지 골라 주세요 — 다른 매출로 옮기기 또는 수금 기록 지우기',
        v_dep_count, to_char(v_dep_sum, 'FM999,999,999,999,990');
    END IF;
    IF p_payment = 'move' THEN
      IF NOT v_has_target THEN
        RAISE EXCEPTION '수금 기록을 옮길 매출을 골라 주세요';
      END IF;
      IF v_target.status = 'settled' THEN
        RAISE EXCEPTION '대상 매출 %은(는) 이미 수금완료라 옮기면 같은 돈이 두 번 잡힙니다 — 그 수금에 이 돈이 들어 있으면 수금 기록 지우기를 고르세요', v_target.doc_no;
      END IF;
      UPDATE bank_transaction SET
        sale_id    = p_target_sale_id,
        partner_id = CASE WHEN partner_id IS NOT DISTINCT FROM v_sale.partner_id THEN v_target.partner_id ELSE partner_id END,
        notes      = concat_ws(' ', notes, '[' || v_sale.doc_no || ' 삭제로 ' || v_target.doc_no || '에 이관]')
      WHERE sale_id = p_sale_id AND deleted_at IS NULL AND amount_krw > 0
        AND purchase_id IS NULL AND receipt_id IS NULL AND book = v_sale.book;

      -- 대상이 납품완료(연체)이고 입금이 합계를 채우면 수금완료 — 마지막 입금의 날짜·통장으로.
      SELECT COALESCE(sum(amount_krw), 0) INTO v_received
      FROM bank_transaction
      WHERE sale_id = p_target_sale_id AND deleted_at IS NULL AND amount_krw > 0 AND book = v_target.book;
      v_excess := GREATEST(v_received - v_target.total_krw, 0);
      IF v_target.status IN ('delivered', 'overdue') AND v_received >= v_target.total_krw THEN
        SELECT txn_on, bank_account_id INTO v_last_on, v_last_acct
        FROM bank_transaction
        WHERE sale_id = p_target_sale_id AND deleted_at IS NULL AND amount_krw > 0 AND book = v_target.book
        ORDER BY txn_on DESC, created_at DESC
        LIMIT 1;
        UPDATE sale
        SET status = 'settled', settled_on = v_last_on, receive_bank_account_id = v_last_acct, updated_by = auth.uid()
        WHERE id = p_target_sale_id;
        v_target_settled := true;
      END IF;
      v_pay_text := format('수금 %s건 %s원 → %s%s%s', v_dep_count, to_char(v_dep_sum, 'FM999,999,999,999,990'),
                           v_target.doc_no,
                           CASE WHEN v_target_settled THEN '(수금완료 처리)' ELSE '' END,
                           CASE WHEN v_excess > 0 THEN '(합계보다 ' || to_char(v_excess, 'FM999,999,999,999,990') || '원 많음)' ELSE '' END);
    ELSE
      UPDATE bank_transaction SET
        deleted_at = now(),
        notes      = concat_ws(' ', notes, '[' || v_sale.doc_no || ' 삭제로 수금 기록 지움' || COALESCE(': ' || v_reason, '') || ']')
      WHERE sale_id = p_sale_id AND deleted_at IS NULL AND amount_krw > 0
        AND purchase_id IS NULL AND receipt_id IS NULL AND book = v_sale.book;
      v_pay_text := format('수금 %s건 %s원 기록 지움', v_dep_count, to_char(v_dep_sum, 'FM999,999,999,999,990'));
    END IF;
  END IF;

  -- 1-2) 그 밖에 이 매출을 가리키는 통장 거래(출금·매입 겸용 등 — 정상 흐름엔 없음)는 거래는 두고 연결만 푼다.
  --      다른 책 거래엔 이 매출 번호를 적지 않는다(B계좌 격리).
  UPDATE bank_transaction SET
    sale_id = NULL,
    notes   = CASE WHEN book = v_sale.book
                   THEN concat_ws(' ', notes, '[매출 ' || v_sale.doc_no || ' 삭제로 연결 해제]')
                   ELSE notes END
  WHERE sale_id = p_sale_id AND deleted_at IS NULL;
  GET DIAGNOSTICS v_detached = ROW_COUNT;

  -- 1-3) 세금계산서 — 국세청에 있는 문서는 지우지 않는다.
  SELECT * INTO v_inv FROM tax_invoice
  WHERE sale_id = p_sale_id AND deleted_at IS NULL AND state <> 'cancelled'
  ORDER BY created_at DESC
  LIMIT 1;
  v_has_inv := FOUND;
  v_ext := NOT v_has_inv AND v_sale.tax_invoice_issued_on IS NOT NULL AND v_sale.book <> 'b';

  IF v_has_inv AND v_inv.state IN ('draft', 'failed') THEN
    UPDATE tax_invoice
    SET state = 'cancelled',
        internal_note = concat_ws(' ', internal_note, '[매출 ' || v_sale.doc_no || ' 삭제로 정리 ' || v_today || ']'),
        updated_by = auth.uid()
    WHERE id = v_inv.id;
    v_inv_result := 'cleaned';
    v_inv_text := '미발행 계산서 기록 정리';
  ELSIF v_has_inv OR v_ext THEN
    v_inv_label := CASE WHEN v_has_inv THEN COALESCE(v_inv.nts_confirm_num, v_inv.mgt_key)
                        ELSE '시스템 밖 발행분(' || v_sale.tax_invoice_issued_on || ')' END;
    IF p_invoice IS NULL THEN
      RAISE EXCEPTION '발행된 세금계산서(%)가 있습니다 — 대상 매출로 옮길지, 국세청 기록으로 남기고 지울지 골라 주세요', v_inv_label;
    END IF;
    IF p_invoice = 'move' THEN
      IF NOT v_has_target THEN
        RAISE EXCEPTION '계산서를 옮길 매출을 골라 주세요';
      END IF;
      IF v_target.partner_id <> v_sale.partner_id THEN
        RAISE EXCEPTION '거래처가 다른 매출로는 계산서를 옮길 수 없습니다';
      END IF;
      IF NOT v_target.is_documented THEN
        RAISE EXCEPTION '무자료 매출로는 계산서를 옮길 수 없습니다';
      END IF;
      IF v_target.tax_invoice_issued_on IS NOT NULL
         OR EXISTS (SELECT 1 FROM tax_invoice WHERE sale_id = p_target_sale_id AND deleted_at IS NULL AND state <> 'cancelled') THEN
        RAISE EXCEPTION '대상 매출 %에 이미 계산서가 있습니다(발행 기록 또는 발행 완료 표시)', v_target.doc_no;
      END IF;
      -- 금액 — 발행 기록이 있으면 계산서 금액, 시스템 밖 발행분이면 지우는 매출 금액과 같아야 한다.
      v_inv_supply := COALESCE(v_inv.supply_krw, v_sale.subtotal_krw);
      v_inv_vat := COALESCE(v_inv.vat_krw, v_sale.vat_krw);
      IF v_target.subtotal_krw <> v_inv_supply OR v_target.vat_krw <> v_inv_vat THEN
        RAISE EXCEPTION '대상 매출 금액(공급가 %원·세액 %원)이 계산서(공급가 %원·세액 %원)와 달라 옮길 수 없습니다 — 금액이 바뀌면 수정세금계산서가 필요합니다',
          to_char(v_target.subtotal_krw, 'FM999,999,999,999,990'), to_char(v_target.vat_krw, 'FM999,999,999,999,990'),
          to_char(v_inv_supply, 'FM999,999,999,999,990'), to_char(v_inv_vat, 'FM999,999,999,999,990');
      END IF;
      IF v_has_inv THEN
        UPDATE tax_invoice
        SET sale_id = p_target_sale_id,
            internal_note = concat_ws(' ', internal_note, '[매출 ' || v_sale.doc_no || ' → ' || v_target.doc_no || ' 이관 ' || v_today || ']'),
            updated_by = auth.uid()
        WHERE id = v_inv.id;
        UPDATE hometax_invoice
        SET sale_id = p_target_sale_id,
            notes = concat_ws(' | ', notes, '매출 ' || v_sale.doc_no || ' → ' || v_target.doc_no || ' 이관(' || v_today || ')')
        WHERE sale_id = p_sale_id AND deleted_at IS NULL;
        GET DIAGNOSTICS v_ht_moved = ROW_COUNT;
      END IF;
      UPDATE sale
      SET tax_invoice_issued_on = COALESCE(v_sale.tax_invoice_issued_on, v_inv.write_date),
          tax_doc_no = COALESCE(v_inv.nts_confirm_num, v_sale.tax_doc_no),
          updated_by = auth.uid()
      WHERE id = p_target_sale_id;
      v_inv_result := 'moved';
      v_inv_text := '계산서 ' || v_inv_label || ' → ' || v_target.doc_no;
    ELSE
      IF v_has_inv THEN
        UPDATE tax_invoice
        SET internal_note = concat_ws(' ', internal_note, '[매출 ' || v_sale.doc_no || ' 삭제 ' || v_today
                                        || ' — 수정세금계산서(−)·발행취소 확인 필요' || COALESCE(': ' || v_reason, '') || ']'),
            updated_by = auth.uid()
        WHERE id = v_inv.id;
      ELSE
        -- 시스템 밖 발행분 — 정리 필요 목록과 홈택스 대사가 알아보게 수기 기록을 남긴다(금액·거래처·발행 표시일).
        SELECT * INTO v_partner FROM partner WHERE id = v_sale.partner_id;
        INSERT INTO tax_invoice (
          book, sale_id, provider, mgt_key, nts_confirm_num, state, purpose, write_date,
          supplier, buyer, lines, supply_krw, vat_krw, total_krw, internal_note, issued_at
        ) VALUES (
          v_sale.book, p_sale_id, 'manual', 'ext-' || v_sale.book || '-' || v_sale.doc_no,
          COALESCE(v_nts, v_sale.tax_doc_no), 'issued', 'charge', v_sale.tax_invoice_issued_on,
          COALESCE((SELECT jsonb_build_object('corpNum', regexp_replace(COALESCE(c.business_no, ''), '\D', '', 'g'), 'name', c.name)
                    FROM company_profile c WHERE c.book = v_sale.book LIMIT 1), '{}'::jsonb),
          jsonb_build_object('corpNum', regexp_replace(COALESCE(v_partner.business_no, ''), '\D', '', 'g'), 'name', v_partner.name),
          '[]'::jsonb, v_sale.subtotal_krw, v_sale.vat_krw, v_sale.total_krw,
          '[매출 ' || v_sale.doc_no || ' 삭제 ' || v_today || ' — 시스템 밖 발행분(발행 완료 표시) 기록 · 수정세금계산서(−)·발행취소 확인 필요'
            || COALESCE(': ' || v_reason, '') || ']',
          now()
        )
        RETURNING * INTO v_inv;
        v_has_inv := true;
      END IF;
      v_inv_result := 'kept';
      v_inv_text := '계산서 ' || v_inv_label || ' 국세청 기록 유지(수정세금계산서 확인)';
    END IF;
  END IF;

  -- 1-4) 홈택스 수집본 — 아직 이 매출을 가리키면(계산서를 옮기지 않은 경우) 일치·연결은 '무시(매출 삭제)'로 두어
  --      다음 대사에서 같은 계산서로 매출을 되살리지 않게 한다. 후보 등은 연결만 푼다.
  UPDATE hometax_invoice
  SET match_status  = CASE WHEN match_status IN ('matched', 'linked') THEN 'ignored' ELSE 'unmatched' END,
      ignore_reason = CASE WHEN match_status IN ('matched', 'linked')
                           THEN '매출 ' || v_sale.doc_no || ' 삭제(' || v_today || ')' ELSE ignore_reason END,
      sale_id       = CASE WHEN match_status IN ('matched', 'linked') THEN sale_id ELSE NULL END,
      matched_at    = NULL,
      notes         = concat_ws(' | ', notes, '매출 ' || v_sale.doc_no || ' 삭제(' || v_today || ') — 수정세금계산서·대체 매출 확인')
  WHERE sale_id = p_sale_id AND deleted_at IS NULL;
  GET DIAGNOSTICS v_ht_released = ROW_COUNT;

  -- 1-5) 재고 할당 — 지운 매출의 출고는 없던 일로(재고로 돌아감). 감사 기록(trg_audit_allocation)은 남는다.
  DELETE FROM sale_line_allocation a
  USING sale_line sl
  WHERE a.sale_line_id = sl.id AND sl.sale_id = p_sale_id;
  GET DIAGNOSTICS v_alloc = ROW_COUNT;

  -- 1-6) 견적 출처 — 대상에 비어 있으면 넘긴다. 대상 없이 지우고 그 견적의 산 매출이 더 없으면 '발송'으로 되돌려 다시 전환할 수 있게.
  IF v_sale.source_quote_id IS NOT NULL THEN
    IF v_has_target THEN
      IF v_target.source_quote_id IS NULL THEN
        UPDATE sale SET source_quote_id = v_sale.source_quote_id WHERE id = p_target_sale_id;
      END IF;
    ELSIF NOT EXISTS (SELECT 1 FROM sale
                      WHERE source_quote_id = v_sale.source_quote_id AND id <> p_sale_id
                        AND deleted_at IS NULL AND status <> 'cancelled') THEN
      UPDATE quote
      SET status = (CASE WHEN sent_on IS NOT NULL THEN 'sent' ELSE 'draft' END)::quote_status
      WHERE id = v_sale.source_quote_id AND status = 'won';
      v_quote_reset := FOUND;
    END IF;
  END IF;

  -- 1-7) 메모 — 지운 매출(감사용)과 대상 매출(연결·옮겨 온 것)에 처리 내용을 남긴다.
  INSERT INTO sale_memo (sale_id, body)
  VALUES (p_sale_id, left(concat_ws(' · ', '[매출 삭제]', v_pay_text, v_inv_text,
                                    CASE WHEN v_has_target THEN '대상 ' || v_target.doc_no END,
                                    CASE WHEN v_quote_reset THEN '견적을 발송 상태로 되돌림' END,
                                    '사유: ' || v_reason), 2000));
  IF v_has_target THEN
    INSERT INTO sale_memo (sale_id, body)
    VALUES (p_target_sale_id, left(concat_ws(' · ',
                                             '[삭제 매출 연결] ' || v_sale.doc_no || '(' || to_char(v_sale.total_krw, 'FM999,999,999,999,990') || '원) 삭제',
                                             v_pay_text, v_inv_text, '사유: ' || v_reason), 2000));
  END IF;

  -- 1-8) 라인·헤더 soft delete — 헤더는 이 함수만 바꿀 수 있다(trg_sale_guard_update).
  UPDATE sale_line SET deleted_at = now() WHERE sale_id = p_sale_id AND deleted_at IS NULL;
  PERFORM set_config('app.sale_delete', 'on', true);
  UPDATE sale SET deleted_at = now(), updated_by = auth.uid() WHERE id = p_sale_id;
  PERFORM set_config('app.sale_delete', '', true);

  RETURN jsonb_build_object(
    'doc_no',         v_sale.doc_no,
    'book',           v_sale.book,
    'payment',        CASE WHEN v_dep_count = 0 THEN 'none' ELSE p_payment END,
    'deposit_count',  v_dep_count,
    'deposit_sum',    v_dep_sum,
    'excess',         v_excess,
    'target_id',      p_target_sale_id,
    'target_doc_no',  CASE WHEN v_has_target THEN v_target.doc_no END,
    'target_settled', v_target_settled,
    'invoice',        v_inv_result,
    'invoice_label',  v_inv_label,
    'hometax',        v_ht_moved + v_ht_released,
    'allocations',    v_alloc,
    'detached',       v_detached,
    'quote_reset',    v_quote_reset
  );
END;
$$;

-- ------------------------------------------------------------
-- 2) 매입 삭제 — owner 만
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION delete_purchase(
  p_purchase_id        uuid,
  p_payment            text DEFAULT NULL,  -- 결제 기록: 'move'(대상 매입으로 옮김) | 'void'(결제 기록 지움)
  p_target_purchase_id uuid DEFAULT NULL,  -- 대상 매입(합친·새로 만든 매입, 같은 책)
  p_invoice            text DEFAULT NULL,  -- 공급자 계산서: 'move'(대상 매입으로 옮김) | 'keep'(국세청 기록으로 남김)
  p_reason             text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_pur          purchase%ROWTYPE;
  v_target       purchase%ROWTYPE;
  v_has_target   boolean := p_target_purchase_id IS NOT NULL;
  v_today        text := to_char(now() AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD');
  v_reason       text := left(NULLIF(btrim(COALESCE(p_reason, '')), ''), 300);
  v_block_docs   text;
  v_blocked      boolean;
  v_pay_count    integer := 0;
  v_pay_sum      numeric := 0;
  v_paid         numeric := 0;
  v_excess       numeric := 0;
  v_last_on      date;
  v_last_acct    uuid;
  v_target_paid  boolean := false;
  v_ht_count     integer := 0;
  v_ht_supply    numeric;
  v_ht_vat       numeric;
  v_ht_nts       text;
  v_ext_received boolean := false;
  v_has_invoice  boolean := false;
  v_inv_supply   numeric;
  v_inv_vat      numeric;
  v_inv_label    text;
  v_inv_result   text := 'none';
  v_vat_adjusted boolean := false;
  v_ht_moved     integer := 0;
  v_ht_released  integer := 0;
  v_detached     integer := 0;
  v_lines        integer := 0;
  v_prices       integer := 0;
  v_pay_text     text;
  v_inv_text     text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION '로그인이 필요합니다';
  END IF;
  IF p_payment IS NOT NULL AND p_payment NOT IN ('move', 'void') THEN
    RAISE EXCEPTION '결제 기록 처리 방법이 올바르지 않습니다';
  END IF;
  IF p_invoice IS NOT NULL AND p_invoice NOT IN ('move', 'keep') THEN
    RAISE EXCEPTION '계산서 처리 방법이 올바르지 않습니다';
  END IF;
  IF p_target_purchase_id = p_purchase_id THEN
    RAISE EXCEPTION '지우는 매입 자신을 대상으로 고를 수 없습니다';
  END IF;

  -- 지울 매입·대상 매입을 id 순서로 잠근다 — 결제·품목 수정·다른 삭제와 동시에 돌아도 꼬이지 않게.
  PERFORM 1 FROM purchase WHERE id IN (p_purchase_id, p_target_purchase_id) ORDER BY id FOR UPDATE;

  SELECT * INTO v_pur FROM purchase WHERE id = p_purchase_id AND deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION '매입을 찾을 수 없습니다(이미 삭제됐을 수 있습니다)';
  END IF;
  IF NOT current_user_has_book_role(v_pur.book, 'owner') THEN
    RAISE EXCEPTION '매입 삭제는 소유자(owner)만 할 수 있습니다';
  END IF;
  IF v_pur.purchase_subtype <> 'external' OR v_pur.transfer_id IS NOT NULL THEN
    RAISE EXCEPTION '책 간 이관 매입은 매입 삭제로 지울 수 없습니다(이관 취소로 처리)';
  END IF;
  IF EXISTS (SELECT 1 FROM promissory_note WHERE purchase_id = p_purchase_id AND deleted_at IS NULL) THEN
    RAISE EXCEPTION '어음이 연결된 매입은 삭제할 수 없습니다(어음 연결을 먼저 정리하세요)';
  END IF;

  -- 재고 이력 — 이 매입의 lot 을 살아 있는 매출이 출고해 갔거나(할당), 가공·절단·재고 조정이 걸려 있으면 지우지 않는다.
  -- (할당을 풀면 그 매출의 원가가 바뀌고, 남기면 지운 lot 에 원가가 묶인다 — 0093 품목 수정 가드와 같은 기준)
  SELECT
    bool_or(TRUE),
    string_agg(DISTINCT s.doc_no, ', ') FILTER (WHERE s.book = v_pur.book)
  INTO v_blocked, v_block_docs
  FROM purchase_line pl
  LEFT JOIN sale_line_allocation a ON a.purchase_line_id = pl.id
  LEFT JOIN sale_line sl ON sl.id = a.sale_line_id AND sl.deleted_at IS NULL
  LEFT JOIN sale s ON s.id = sl.sale_id AND s.deleted_at IS NULL AND s.status <> 'cancelled'
  WHERE pl.purchase_id = p_purchase_id AND pl.deleted_at IS NULL
    AND (
      s.id IS NOT NULL
      OR EXISTS (SELECT 1 FROM purchase_line c WHERE c.parent_purchase_line_id = pl.id AND c.deleted_at IS NULL)
      OR EXISTS (SELECT 1 FROM inventory_adjustment ia WHERE ia.source_purchase_line_id = pl.id)
      OR pl.created_by_adjustment_id IS NOT NULL
    );
  IF v_blocked THEN
    RAISE EXCEPTION '출고(매출 할당)·가공·재고 조정 이력이 있는 매입은 삭제할 수 없습니다%',
      COALESCE(' — 출고한 매출 ' || v_block_docs || ' 쪽을 먼저 정리하세요', '');
  END IF;

  IF v_has_target THEN
    SELECT * INTO v_target FROM purchase WHERE id = p_target_purchase_id AND deleted_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION '대상 매입을 찾을 수 없습니다';
    END IF;
    IF v_target.book <> v_pur.book THEN
      RAISE EXCEPTION '다른 책의 매입으로는 옮길 수 없습니다(3축 분리)';
    END IF;
    IF v_target.purchase_subtype <> 'external' OR v_target.transfer_id IS NOT NULL THEN
      RAISE EXCEPTION '책 간 이관 매입은 대상으로 고를 수 없습니다';
    END IF;
  END IF;

  -- 1-1) 공급자 계산서 — 홈택스 매입 수집본 연결·승인번호, 또는 승인번호 없이 '계산서 수취'만 표시된 자료 매입
  --      (B계좌는 무자료라 없음). 수집본이 여러 장(당초·수정(−)·재발행 묶음)이면 순합계로 본다(수정(−)은 음수).
  SELECT count(*), sum(supply_amount), sum(tax_amount)
  INTO v_ht_count, v_ht_supply, v_ht_vat
  FROM hometax_invoice
  WHERE purchase_id = p_purchase_id AND deleted_at IS NULL;
  -- 대표 승인번호 — 매입의 증빙 번호가 연결 수집본에 있으면 그 장(묶음의 재발행 장), 아니면 (+) 최신 장.
  SELECT nts_confirm_num INTO v_ht_nts
  FROM hometax_invoice
  WHERE purchase_id = p_purchase_id AND deleted_at IS NULL
  ORDER BY (lower(regexp_replace(nts_confirm_num, '[^0-9A-Za-z]', '', 'g'))
              = lower(regexp_replace(COALESCE(v_pur.tax_doc_no, ''), '[^0-9A-Za-z]', '', 'g'))) DESC,
           (total_amount > 0) DESC, write_date DESC, nts_confirm_num DESC
  LIMIT 1;
  -- 승인번호 없이 수취만 표시 — 수집본이 아직 연결 전(매일 수집은 미연결로 쌓임)이라도 지운 뒤 다음 대사가 그 계산서로
  -- 매입을 되살리지 않게 고르게 한다(지운 매입은 거래처·합계·날짜로 D_deleted 판정, 0094 시스템 밖 발행분과 같은 원칙).
  v_ext_received := v_ht_count = 0 AND v_pur.tax_doc_no IS NULL AND v_pur.book <> 'b'
                    AND v_pur.is_documented AND v_pur.tax_invoice_received_on IS NOT NULL;
  v_has_invoice := v_ht_count > 0 OR (v_pur.book <> 'b' AND v_pur.tax_doc_no IS NOT NULL) OR v_ext_received;

  IF v_has_invoice THEN
    v_inv_label := COALESCE(v_ht_nts, v_pur.tax_doc_no,
                            '수취분(승인번호 없음·수취일 ' || to_char(v_pur.tax_invoice_received_on, 'YYYY-MM-DD') || ')');
    IF p_invoice IS NULL THEN
      IF v_ext_received THEN
        RAISE EXCEPTION '계산서 수취로 표시된 매입입니다(승인번호 없음) — 대상 매입으로 옮길지, 국세청 기록으로 남기고 지울지 골라 주세요';
      END IF;
      RAISE EXCEPTION '공급자 세금계산서(%)가 연결된 매입입니다 — 대상 매입으로 옮길지, 국세청 기록으로 남기고 지울지 골라 주세요', v_inv_label;
    END IF;
    IF p_invoice = 'move' THEN
      IF NOT v_has_target THEN
        RAISE EXCEPTION '계산서를 옮길 매입을 골라 주세요';
      END IF;
      IF v_target.partner_id <> v_pur.partner_id THEN
        RAISE EXCEPTION '매입처가 다른 매입으로는 계산서를 옮길 수 없습니다';
      END IF;
      IF NOT v_target.is_documented THEN
        RAISE EXCEPTION '무자료 매입으로는 계산서를 옮길 수 없습니다';
      END IF;
      IF v_target.tax_doc_no IS NOT NULL
         OR EXISTS (SELECT 1 FROM hometax_invoice WHERE purchase_id = p_target_purchase_id AND deleted_at IS NULL) THEN
        RAISE EXCEPTION '대상 매입 %에 이미 계산서가 있습니다(승인번호 또는 홈택스 연결)', v_target.doc_no;
      END IF;
      v_inv_supply := COALESCE(v_ht_supply, v_pur.subtotal_krw);
      v_inv_vat := COALESCE(v_ht_vat, v_pur.vat_krw);
      IF v_target.subtotal_krw <> v_inv_supply THEN
        RAISE EXCEPTION '대상 매입 공급가(%원)가 계산서 공급가(%원)와 달라 옮길 수 없습니다 — 금액이 바뀌면 공급자에게 수정세금계산서가 필요합니다',
          to_char(v_target.subtotal_krw, 'FM999,999,999,999,990'), to_char(v_inv_supply, 'FM999,999,999,999,990');
      END IF;
      IF v_target.vat_krw <> v_inv_vat THEN
        -- 공급자 세액 끝전(절사) 차이 — 국세청 계산서가 기준(0093 합계 고정과 같은 원칙). 대상에 결제 기록이 없을 때만 맞춘다.
        IF v_target.paid_on IS NOT NULL
           OR abs(v_target.vat_krw - v_inv_vat) > 10
           OR EXISTS (SELECT 1 FROM bank_transaction WHERE purchase_id = p_target_purchase_id AND deleted_at IS NULL AND amount_krw < 0) THEN
          RAISE EXCEPTION '대상 매입 세액(%원)이 계산서 세액(%원)과 달라 옮길 수 없습니다',
            to_char(v_target.vat_krw, 'FM999,999,999,999,990'), to_char(v_inv_vat, 'FM999,999,999,999,990');
        END IF;
        UPDATE purchase
        SET vat_krw = v_inv_vat, total_krw = v_target.subtotal_krw + v_inv_vat, updated_by = auth.uid()
        WHERE id = p_target_purchase_id;
        v_target.vat_krw := v_inv_vat;
        v_target.total_krw := v_target.subtotal_krw + v_inv_vat;
        v_vat_adjusted := true;
      END IF;
      UPDATE hometax_invoice
      SET purchase_id = p_target_purchase_id,
          notes = concat_ws(' | ', notes, '매입 ' || v_pur.doc_no || ' → ' || v_target.doc_no || ' 이관(' || v_today || ')')
      WHERE purchase_id = p_purchase_id AND deleted_at IS NULL;
      GET DIAGNOSTICS v_ht_moved = ROW_COUNT;
      UPDATE purchase
      SET tax_doc_no = COALESCE(v_ht_nts, v_pur.tax_doc_no),
          tax_invoice_received_on = COALESCE(tax_invoice_received_on, v_pur.tax_invoice_received_on),
          updated_by = auth.uid()
      WHERE id = p_target_purchase_id;
      v_inv_result := 'moved';
      v_inv_text := '계산서 ' || v_inv_label || ' → ' || v_target.doc_no
                    || CASE WHEN v_vat_adjusted THEN '(세액을 계산서 기준으로 맞춤)' ELSE '' END;
    ELSE
      v_inv_result := 'kept';
      v_inv_text := '계산서 ' || v_inv_label || ' 국세청 기록 유지(공급자 수정세금계산서·대체 매입 확인)';
    END IF;
  END IF;

  -- 1-2) 결제 기록 — 이 매입의 출금(같은 책, 매출·영수증 겸용 아님).
  SELECT count(*), COALESCE(sum(-amount_krw), 0) INTO v_pay_count, v_pay_sum
  FROM bank_transaction
  WHERE purchase_id = p_purchase_id AND deleted_at IS NULL AND amount_krw < 0
    AND sale_id IS NULL AND receipt_id IS NULL AND book = v_pur.book;

  IF v_pay_count > 0 THEN
    IF p_payment IS NULL THEN
      RAISE EXCEPTION '결제 기록(출금 %건, %원)을 어떻게 할지 골라 주세요 — 다른 매입으로 옮기기 또는 결제 기록 지우기',
        v_pay_count, to_char(v_pay_sum, 'FM999,999,999,999,990');
    END IF;
    IF p_payment = 'move' THEN
      IF NOT v_has_target THEN
        RAISE EXCEPTION '결제 기록을 옮길 매입을 골라 주세요';
      END IF;
      IF v_target.paid_on IS NOT NULL THEN
        RAISE EXCEPTION '대상 매입 %은(는) 이미 결제완료라 옮기면 같은 돈이 두 번 나갑니다 — 그 결제에 이 돈이 들어 있으면 결제 기록 지우기를 고르세요', v_target.doc_no;
      END IF;
      UPDATE bank_transaction SET
        purchase_id = p_target_purchase_id,
        partner_id  = CASE WHEN partner_id IS NOT DISTINCT FROM v_pur.partner_id THEN v_target.partner_id ELSE partner_id END,
        notes       = concat_ws(' ', notes, '[매입 ' || v_pur.doc_no || ' 삭제로 ' || v_target.doc_no || '에 이관]')
      WHERE purchase_id = p_purchase_id AND deleted_at IS NULL AND amount_krw < 0
        AND sale_id IS NULL AND receipt_id IS NULL AND book = v_pur.book;

      -- 출금이 대상 합계를 채우면 결제완료 — 마지막 출금의 날짜·통장으로(매입 결제엔 입고 조건이 없다).
      SELECT COALESCE(sum(-amount_krw), 0) INTO v_paid
      FROM bank_transaction
      WHERE purchase_id = p_target_purchase_id AND deleted_at IS NULL AND amount_krw < 0 AND book = v_target.book;
      v_excess := GREATEST(v_paid - v_target.total_krw, 0);
      IF v_paid >= v_target.total_krw THEN
        SELECT txn_on, bank_account_id INTO v_last_on, v_last_acct
        FROM bank_transaction
        WHERE purchase_id = p_target_purchase_id AND deleted_at IS NULL AND amount_krw < 0 AND book = v_target.book
        ORDER BY txn_on DESC, created_at DESC
        LIMIT 1;
        UPDATE purchase
        SET paid_on = v_last_on, pay_bank_account_id = v_last_acct, updated_by = auth.uid()
        WHERE id = p_target_purchase_id;
        v_target_paid := true;
      END IF;
      v_pay_text := format('결제 %s건 %s원 → %s%s%s', v_pay_count, to_char(v_pay_sum, 'FM999,999,999,999,990'),
                           v_target.doc_no,
                           CASE WHEN v_target_paid THEN '(결제완료 처리)' ELSE '' END,
                           CASE WHEN v_excess > 0 THEN '(합계보다 ' || to_char(v_excess, 'FM999,999,999,999,990') || '원 많음)' ELSE '' END);
    ELSE
      UPDATE bank_transaction SET
        deleted_at = now(),
        notes      = concat_ws(' ', notes, '[매입 ' || v_pur.doc_no || ' 삭제로 결제 기록 지움' || COALESCE(': ' || v_reason, '') || ']')
      WHERE purchase_id = p_purchase_id AND deleted_at IS NULL AND amount_krw < 0
        AND sale_id IS NULL AND receipt_id IS NULL AND book = v_pur.book;
      v_pay_text := format('결제 %s건 %s원 기록 지움', v_pay_count, to_char(v_pay_sum, 'FM999,999,999,999,990'));
    END IF;
  END IF;

  -- 1-3) 그 밖에 이 매입을 가리키는 통장 거래(입금·매출 겸용 등 — 정상 흐름엔 없음)는 거래는 두고 연결만 푼다.
  UPDATE bank_transaction SET
    purchase_id = NULL,
    notes = CASE WHEN book = v_pur.book
                 THEN concat_ws(' ', notes, '[매입 ' || v_pur.doc_no || ' 삭제로 연결 해제]')
                 ELSE notes END
  WHERE purchase_id = p_purchase_id AND deleted_at IS NULL;
  GET DIAGNOSTICS v_detached = ROW_COUNT;

  -- 1-4) 홈택스 매입 수집본 — 아직 이 매입을 가리키면(옮기지 않은 경우) '무시(매입 삭제)'로. 다음 대사가 매입을 되살리지
  --      않고, 홈택스 화면 '정리 필요'에 뜬다(공급자 수정세금계산서·대체 매입 확인 뒤 정리 완료).
  UPDATE hometax_invoice
  SET match_status  = 'ignored',
      ignore_reason = '매입 ' || v_pur.doc_no || ' 삭제(' || v_today || ') — 공급자 수정세금계산서(−)·대체 매입 확인',
      matched_at    = NULL,
      notes         = concat_ws(' | ', notes, '매입 ' || v_pur.doc_no || ' 삭제(' || v_today || ')')
  WHERE purchase_id = p_purchase_id AND deleted_at IS NULL;
  GET DIAGNOSTICS v_ht_released = ROW_COUNT;

  -- 1-5) 매입 단가로 쌓인 시세(purchase_derived) — 지운 매입의 값이 오늘 시세·재고 평가에 남지 않게.
  DELETE FROM price_history WHERE source = 'purchase_derived' AND source_label = p_purchase_id::text;
  GET DIAGNOSTICS v_prices = ROW_COUNT;

  -- 1-6) 메모 — 지운 매입(감사용)과 대상 매입(연결·옮겨 온 것).
  INSERT INTO purchase_memo (purchase_id, body)
  VALUES (p_purchase_id, left(concat_ws(' · ', '[매입 삭제]', v_pay_text, v_inv_text,
                                        CASE WHEN v_has_target THEN '대상 ' || v_target.doc_no END,
                                        '사유: ' || v_reason), 2000));
  IF v_has_target THEN
    INSERT INTO purchase_memo (purchase_id, body)
    VALUES (p_target_purchase_id, left(concat_ws(' · ',
                                                 '[삭제 매입 연결] ' || v_pur.doc_no || '(' || to_char(v_pur.total_krw, 'FM999,999,999,999,990') || '원) 삭제',
                                                 v_pay_text, v_inv_text, '사유: ' || v_reason), 2000));
  END IF;

  -- 1-7) 라인(재고 lot)·헤더 soft delete — 이 함수만 바꿀 수 있다(trg_purchase_guard_update·trg_purchase_line_guard_update).
  PERFORM set_config('app.purchase_delete', 'on', true);
  UPDATE purchase_line SET deleted_at = now() WHERE purchase_id = p_purchase_id AND deleted_at IS NULL;
  GET DIAGNOSTICS v_lines = ROW_COUNT;
  UPDATE purchase SET deleted_at = now(), updated_by = auth.uid() WHERE id = p_purchase_id;
  PERFORM set_config('app.purchase_delete', '', true);

  RETURN jsonb_build_object(
    'doc_no',        v_pur.doc_no,
    'book',          v_pur.book,
    'payment',       CASE WHEN v_pay_count = 0 THEN 'none' ELSE p_payment END,
    'pay_count',     v_pay_count,
    'pay_sum',       v_pay_sum,
    'excess',        v_excess,
    'target_id',     p_target_purchase_id,
    'target_doc_no', CASE WHEN v_has_target THEN v_target.doc_no END,
    'target_paid',   v_target_paid,
    'invoice',       v_inv_result,
    'invoice_label', v_inv_label,
    'vat_adjusted',  v_vat_adjusted,
    'hometax',       v_ht_moved + v_ht_released,
    'lines',         v_lines,
    'prices',        v_prices,
    'detached',      v_detached
  );
END;
$$;

-- ------------------------------------------------------------
-- 3) 역할 부여·변경·회수 — owner 만
--    0028 과 같은 방식: 정책이 user_book_role 을 직접 조회하면 재귀하므로 함수로 감싼다
--    (SECURITY INVOKER — 읽기 정책이 본인 행만 보여 주므로 충분).
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION current_user_is_owner_any_book()
RETURNS BOOLEAN AS $$
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM user_book_role
     WHERE user_id = auth.uid()
       AND role = 'owner'
  );
END;
$$ LANGUAGE plpgsql STABLE SECURITY INVOKER
   SET search_path = public, pg_temp;

REVOKE ALL ON FUNCTION current_user_is_owner_any_book() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION current_user_is_owner_any_book() TO authenticated;

DROP POLICY IF EXISTS p_user_book_role_insert ON user_book_role;
DROP POLICY IF EXISTS p_user_book_role_update ON user_book_role;
DROP POLICY IF EXISTS p_user_book_role_delete ON user_book_role;

CREATE POLICY p_user_book_role_insert ON user_book_role FOR INSERT
  WITH CHECK (current_user_is_owner_any_book());

CREATE POLICY p_user_book_role_update ON user_book_role FOR UPDATE
  USING (current_user_is_owner_any_book())
  WITH CHECK (current_user_is_owner_any_book());

CREATE POLICY p_user_book_role_delete ON user_book_role FOR DELETE
  USING (current_user_is_owner_any_book());
