import type { SupabaseClient } from "@supabase/supabase-js";
import type { Book } from "@/lib/book";
import { digitsOnly } from "@/lib/format";

/** 책의 사업자번호(숫자만) — company_profile. 엑셀 행의 방향(매출/매입)을 판정하는 기준. */
export async function corpNumForBook(sb: SupabaseClient, book: Book): Promise<string> {
  const { data, error } = await sb.from("company_profile").select("business_no").eq("book", book).maybeSingle();
  if (error) throw new Error(`회사정보 조회 실패: ${error.message}`);
  const corp = digitsOnly(data?.business_no);
  if (corp.length !== 10) throw new Error(`${book} 책의 사업자등록번호가 회사정보에 없거나 형식이 다릅니다.`);
  return corp;
}
