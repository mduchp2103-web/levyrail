import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { CODES, type CodeName } from "./codes.js";

export type MatrixOutcome = "calculated" | "needs_review" | "pending_validation" | "unsupported";

export interface MatrixRow {
  /** Stable id; the test runs the engine on a scenario with this id. */
  id: string;
  area: string;
  situation: string;
  outcome: MatrixOutcome;
  /** Codes the engine must emit for this situation (names, without `:<detail>`). */
  codes: CodeName[];
}

const row = (
  id: string,
  area: string,
  situation: string,
  outcome: MatrixOutcome,
  ...codes: CodeName[]
): MatrixRow => ({
  id,
  area,
  situation,
  outcome,
  codes,
});

/**
 * What the engine does, situation by situation. Every row is checked against the engine by
 * test/support-matrix.test.ts, so this table cannot drift from the code.
 */
export const SUPPORT_MATRIX: readonly MatrixRow[] = [
  // Decision table (X = seller's country, Y = buyer's country in the EU)
  row(
    "eu-b2b-domestic",
    "Bảng quyết định",
    "Bên bán EU (X), doanh nghiệp ở X",
    "calculated",
    "PLACE_DOMESTIC",
    "SELLER_LIABLE",
  ),
  row(
    "eu-b2b-cross",
    "Bảng quyết định",
    "Bên bán EU (X), doanh nghiệp ở Y ≠ X",
    "calculated",
    "REVERSE_CHARGE_APPLIES",
  ),
  row(
    "noneu-b2b",
    "Bảng quyết định",
    "Bên bán ngoài EU, doanh nghiệp ở Y",
    "calculated",
    "REVERSE_CHARGE_APPLIES",
  ),
  row(
    "eu-b2c-domestic",
    "Bảng quyết định",
    "Bên bán EU (X), người tiêu dùng ở X",
    "calculated",
    "PLACE_DOMESTIC",
    "SELLER_LIABLE",
  ),
  row(
    "eu-b2c-elected",
    "Bảng quyết định",
    "Bên bán EU, người tiêu dùng ở Y ≠ X, đã chọn đánh thuế tại nước người mua",
    "calculated",
    "DESTINATION_ELECTED",
  ),
  row(
    "eu-b2c-exceeded",
    "Bảng quyết định",
    "Bên bán EU, người tiêu dùng ở Y ≠ X, vượt ngưỡng €10.000",
    "calculated",
    "THRESHOLD_EXCEEDED",
  ),
  row(
    "eu-b2c-no-scheme",
    "Bảng quyết định",
    "Bên bán EU, người tiêu dùng ở Y ≠ X, gói không có ngưỡng",
    "calculated",
    "NO_SMALL_SELLER_SCHEME",
  ),
  row(
    "eu-b2c-below",
    "Bảng quyết định",
    "Bên bán EU một cơ sở, người tiêu dùng ở Y ≠ X, dưới ngưỡng (Điều 59c)",
    "calculated",
    "SMALL_SELLER_THRESHOLD_APPLIED",
  ),
  row(
    "eu-b2c-threshold-unknown",
    "Bảng quyết định",
    "Bên bán EU, người tiêu dùng ở Y ≠ X, không rõ trạng thái ngưỡng",
    "needs_review",
    "SMALL_SELLER_THRESHOLD_UNKNOWN",
  ),
  row(
    "eu-b2c-scope-other",
    "Bảng quyết định",
    "Bên bán EU, dưới ngưỡng, phạm vi ngưỡng của gói không áp được",
    "needs_review",
    "SMALL_SELLER_SCOPE_OTHER",
  ),
  row(
    "noneu-b2c",
    "Bảng quyết định",
    "Bên bán ngoài EU, người tiêu dùng ở Y",
    "calculated",
    "PLACE_CUSTOMER_LOCATION",
  ),

  // Who the buyer is (audit P1-05)
  row(
    "vat-not-bound",
    "Bên mua",
    "Mã VAT hợp lệ nhưng không ràng buộc với bên mua",
    "needs_review",
    "VAT_ID_NOT_BOUND_TO_BUYER",
  ),
  row(
    "mandate-invalid",
    "Bên mua",
    "Agent mua hàng không có mandate hợp lệ",
    "needs_review",
    "MANDATE_INVALID",
  ),
  row(
    "buyer-mismatch",
    "Bên mua",
    "Hồ sơ thuế của pháp nhân khác",
    "needs_review",
    "BUYER_MISMATCH",
  ),
  row(
    "wallet-only",
    "Bên mua",
    "Chỉ có ví / chữ ký ví, không có mã VAT",
    "calculated",
    "CUSTOMER_NO_VAT_ID_CONSUMER",
  ),
  row("vat-invalid", "Bên mua", "VIES báo mã VAT không hợp lệ", "needs_review", "VAT_ID_INVALID"),
  row(
    "vies-unavailable-hold",
    "Bên mua",
    "VIES không khả dụng, gói nói chờ kiểm",
    "pending_validation",
    "VAT_ID_VALIDATION_PENDING",
  ),

  // Where the consumer is
  row(
    "location-insufficient",
    "Vị trí người tiêu dùng",
    "Thiếu bằng chứng vị trí",
    "needs_review",
    "CUSTOMER_LOCATION_INSUFFICIENT",
  ),
  row(
    "location-conflict",
    "Vị trí người tiêu dùng",
    "Bằng chứng mâu thuẫn, hoà",
    "needs_review",
    "CUSTOMER_LOCATION_CONFLICT",
  ),

  // Scope
  row(
    "ess-unknown",
    "Phạm vi",
    "Chưa phân loại có phải dịch vụ điện tử",
    "needs_review",
    "ESS_CLASSIFICATION_UNKNOWN",
  ),
  row("not-ess", "Phạm vi", "Không phải dịch vụ điện tử", "unsupported", "NOT_ESS"),
  row(
    "api-not-electronic",
    "Phạm vi",
    "Gọi API mà gói không coi là dịch vụ điện tử",
    "unsupported",
    "NOT_ELECTRONIC_SERVICE",
  ),
  row(
    "supply-type-other",
    "Phạm vi",
    "Hàng hoá hoặc loại cung cấp khác",
    "unsupported",
    "SUPPLY_TYPE_NOT_SUPPORTED",
  ),
  row(
    "customer-outside-eu",
    "Phạm vi",
    "Bên mua ngoài EU",
    "unsupported",
    "CUSTOMER_OUTSIDE_EU_NOT_SUPPORTED",
  ),
  row(
    "multiple-establishments",
    "Phạm vi",
    "Bên bán có nhiều cơ sở kinh doanh",
    "unsupported",
    "MULTIPLE_ESTABLISHMENTS_NOT_SUPPORTED",
  ),
  row(
    "no-rule-pack",
    "Phạm vi",
    "Không có RulePack cho nước cần dùng",
    "unsupported",
    "NO_RULE_PACK",
  ),
  row(
    "draft-rule-pack",
    "Phạm vi",
    "RulePack còn là bản nháp",
    "needs_review",
    "RULE_PACK_NOT_ACTIVE",
  ),

  // Money and exchange rates
  row(
    "fx-pending",
    "Tiền và tỷ giá",
    "Chưa có tỷ giá sang tiền khai thuế",
    "calculated",
    "FX_PENDING",
  ),
  row(
    "fx-income-tax-method",
    "Tiền và tỷ giá",
    "Người bán chọn tỷ giá theo thuế thu nhập",
    "needs_review",
    "FX_INCOME_TAX_METHOD_NOT_SUPPORTED",
  ),
  row(
    "fx-invoice-before-tax-point",
    "Tiền và tỷ giá",
    "Hoá đơn lập trước tax point",
    "needs_review",
    "FX_INVOICE_BEFORE_TAX_POINT_RULE_MISSING",
  ),
  row(
    "valuation-missing",
    "Tiền và tỷ giá",
    "Trả bằng crypto mà không có định giá",
    "needs_review",
    "VALUATION_MISSING",
  ),
  row(
    "quote-provisional",
    "Tiền và tỷ giá",
    "Báo giá với định giá tạm",
    "calculated",
    "PROVISIONAL_VALUATION",
  ),

  // Platforms (Article 9a)
  row(
    "platform-payment-only",
    "Nền tảng (Điều 9a)",
    "Chỉ xử lý thanh toán (facilitator x402, PSP)",
    "calculated",
    "PLATFORM_PAYMENT_ONLY",
  ),
  row(
    "platform-controls",
    "Nền tảng (Điều 9a)",
    "Nền tảng thu tiền / giao dịch vụ / đặt điều khoản: nền tảng là bên cung cấp",
    "calculated",
    "PLATFORM_CONTROLS_SUPPLY",
  ),
  row(
    "platform-provider-indicated",
    "Nền tảng (Điều 9a)",
    "Bên bán được ghi rõ trên chứng từ và trong hợp đồng",
    "calculated",
    "PLATFORM_PROVIDER_INDICATED",
  ),
  row(
    "platform-outside-eu",
    "Nền tảng (Điều 9a)",
    "Chặng bên bán → nền tảng ngoài EU",
    "unsupported",
    "CUSTOMER_OUTSIDE_EU_NOT_SUPPORTED",
  ),
];

/** Jurisdictions with an active profile in knowledge/profiles/<JUR>/*.yaml ("status: active"). */
export function activeRulePacks(profilesDir: string): string[] {
  const out = new Set<string>();
  let jurs: string[];
  try {
    jurs = readdirSync(profilesDir).filter((d) => statSync(join(profilesDir, d)).isDirectory());
  } catch {
    return [];
  }
  for (const jur of jurs) {
    for (const file of readdirSync(join(profilesDir, jur))) {
      if (!file.endsWith(".yaml")) continue;
      if (/^status:\s*active\s*$/m.test(readFileSync(join(profilesDir, jur, file), "utf8")))
        out.add(jur);
    }
  }
  return [...out].sort();
}

const OUTCOME_TEXT: Record<MatrixOutcome, string> = {
  calculated: "`calculated`: tính ra kết quả",
  needs_review: "`needs_review`: dừng, cần người xem",
  pending_validation: "`pending_validation`: chờ kiểm mã VAT",
  unsupported: "`unsupported`: ngoài phạm vi",
};

/** docs/SUPPORT_MATRIX.md */
export function renderSupportMatrix(active: readonly string[]): string {
  const lines = [
    "# Levyrail – bảng phạm vi máy thuế",
    "",
    "Sinh tự động bằng `pnpm --filter @levyrail/core core:support-matrix` từ `packages/core/src/support-matrix.ts`; mỗi dòng được test chạy lại trên máy thuế. Không sửa tay. Mọi tuyên bố phạm vi trong tài liệu và marketing phải dẫn file này.",
    "",
    "Phạm vi MVP: dịch vụ cung cấp bằng điện tử; bên bán (hoặc nền tảng) có một cơ sở kinh doanh, trong hay ngoài EU; bên mua ở trong EU.",
    "",
    "Kết quả: " + Object.values(OUTCOME_TEXT).join("; ") + ".",
    "",
  ];
  const areas = [...new Set(SUPPORT_MATRIX.map((r) => r.area))];
  for (const area of areas) {
    lines.push(`## ${area}`, "", "| Tình huống | Kết quả | Mã | Lý do |", "|---|---|---|---|");
    for (const r of SUPPORT_MATRIX.filter((x) => x.area === area)) {
      const why = r.codes.map((c) => CODES[c].description).join(" ");
      lines.push(
        `| ${r.situation} | \`${r.outcome}\` | ${r.codes.map((c) => `\`${c}\``).join(", ")} | ${why} |`,
      );
    }
    lines.push("");
  }
  lines.push(
    "## RulePack đang `active`",
    "",
    active.length === 0
      ? "Không có. Chưa có profile nào được kích hoạt trong `knowledge/profiles`, nên với dữ liệu thật máy thuế chưa trả `calculated` cho nước nào."
      : active.map((j) => `- ${j}`).join("\n"),
    "",
    "Danh mục mã đầy đủ: `packages/core/CODES.md`.",
    "",
    "Phạm vi MVP chưa được tax adviser ký duyệt",
    "",
  );
  return lines.join("\n");
}
