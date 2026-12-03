import { test } from "node:test";
import assert from "node:assert/strict";
import { canUploadHometaxExcel, HOMETAX_CASE_LABEL } from "../lib/hometax/upload-shared";

test("엑셀 업로드 — 허용 계정만(대소문자·공백 무시)", () => {
  assert.equal(canUploadHometaxExcel("soongon@gmail.com"), true);
  assert.equal(canUploadHometaxExcel("  Soongon@Gmail.com "), true);
  assert.equal(canUploadHometaxExcel("other@gmail.com"), false);
  assert.equal(canUploadHometaxExcel("soongon@gmail.com.evil.com"), false);
  assert.equal(canUploadHometaxExcel(""), false);
  assert.equal(canUploadHometaxExcel(null), false);
  assert.equal(canUploadHometaxExcel(undefined), false);
});

test("엑셀 업로드 — 대사 케이스마다 화면 라벨이 있다", () => {
  const buy = ["P_link", "P_nts", "P_group", "P_create", "R_create", "K_pending", "D_modify", "D_dup", "D_deleted", "S_skip"];
  const sell = ["B_popbill", "A_link", "D_modify", "X_amount", "N_missing", "D_dup", "D_deleted", "S_skip", "E_system_only"];
  for (const c of [...buy, ...sell]) assert.ok(HOMETAX_CASE_LABEL[c], `라벨 없음: ${c}`);
});
