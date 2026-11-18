# Levyrail – bảng phạm vi máy thuế

Sinh tự động bằng `pnpm --filter @levyrail/core core:support-matrix` từ `packages/core/src/support-matrix.ts`; mỗi dòng được test chạy lại trên máy thuế. Không sửa tay. Mọi tuyên bố phạm vi trong tài liệu và marketing phải dẫn file này.

Phạm vi MVP: dịch vụ cung cấp bằng điện tử; bên bán (hoặc nền tảng) có một cơ sở kinh doanh, trong hay ngoài EU; bên mua ở trong EU.

Kết quả: `calculated`: tính ra kết quả; `needs_review`: dừng, cần người xem; `pending_validation`: chờ kiểm mã VAT; `unsupported`: ngoài phạm vi.

## Bảng quyết định

| Tình huống | Kết quả | Mã | Lý do |
|---|---|---|---|
| Bên bán EU (X), doanh nghiệp ở X | `calculated` | `PLACE_DOMESTIC`, `SELLER_LIABLE` | Customer in the supplier's country: domestic supply. The supplier is liable for the VAT. |
| Bên bán EU (X), doanh nghiệp ở Y ≠ X | `calculated` | `REVERSE_CHARGE_APPLIES` | The business customer accounts for the VAT (reverse charge). |
| Bên bán ngoài EU, doanh nghiệp ở Y | `calculated` | `REVERSE_CHARGE_APPLIES` | The business customer accounts for the VAT (reverse charge). |
| Bên bán EU (X), người tiêu dùng ở X | `calculated` | `PLACE_DOMESTIC`, `SELLER_LIABLE` | Customer in the supplier's country: domestic supply. The supplier is liable for the VAT. |
| Bên bán EU, người tiêu dùng ở Y ≠ X, đã chọn đánh thuế tại nước người mua | `calculated` | `DESTINATION_ELECTED` | The supplier opted to tax B2C supplies in the customer's country. |
| Bên bán EU, người tiêu dùng ở Y ≠ X, vượt ngưỡng €10.000 | `calculated` | `THRESHOLD_EXCEEDED` | The EU cross-border B2C threshold is exceeded. |
| Bên bán EU, người tiêu dùng ở Y ≠ X, gói không có ngưỡng | `calculated` | `NO_SMALL_SELLER_SCHEME` | The rule pack has no small-seller scheme. |
| Bên bán EU một cơ sở, người tiêu dùng ở Y ≠ X, dưới ngưỡng (Điều 59c) | `calculated` | `SMALL_SELLER_THRESHOLD_APPLIED` | Supplier established in one Member State and below the threshold: taxed in the supplier's country. |
| Bên bán EU, người tiêu dùng ở Y ≠ X, không rõ trạng thái ngưỡng | `needs_review` | `SMALL_SELLER_THRESHOLD_UNKNOWN` | The EU cross-border B2C threshold status is unknown. |
| Bên bán EU, dưới ngưỡng, phạm vi ngưỡng của gói không áp được | `needs_review` | `SMALL_SELLER_SCOPE_OTHER` | The rule pack's small-seller scope is not one the engine can apply. |
| Bên bán ngoài EU, người tiêu dùng ở Y | `calculated` | `PLACE_CUSTOMER_LOCATION` | Place of supply is the customer's country. |

## Bên mua

| Tình huống | Kết quả | Mã | Lý do |
|---|---|---|---|
| Mã VAT hợp lệ nhưng không ràng buộc với bên mua | `needs_review` | `VAT_ID_NOT_BOUND_TO_BUYER` | Valid VAT number, but nothing ties it to this buyer. |
| Agent mua hàng không có mandate hợp lệ | `needs_review` | `MANDATE_INVALID` | An agent acted without an active mandate in force at the tax point. |
| Hồ sơ thuế của pháp nhân khác | `needs_review` | `BUYER_MISMATCH` | The tax profile belongs to a different VAT number than the one given. |
| Chỉ có ví / chữ ký ví, không có mã VAT | `calculated` | `CUSTOMER_NO_VAT_ID_CONSUMER` | No VAT number communicated: treated as a non-taxable person. |
| VIES báo mã VAT không hợp lệ | `needs_review` | `VAT_ID_INVALID` | The VAT number was checked and is not valid. |
| VIES không khả dụng, gói nói chờ kiểm | `pending_validation` | `VAT_ID_VALIDATION_PENDING` | VAT number not checked yet; the rule pack says to hold until it is. |

## Vị trí người tiêu dùng

| Tình huống | Kết quả | Mã | Lý do |
|---|---|---|---|
| Thiếu bằng chứng vị trí | `needs_review` | `CUSTOMER_LOCATION_INSUFFICIENT` | Not enough accepted, non-contradictory location evidence. |
| Bằng chứng mâu thuẫn, hoà | `needs_review` | `CUSTOMER_LOCATION_CONFLICT` | Location evidence conflicts and the rule pack gives no usable tie-break. |

## Phạm vi

| Tình huống | Kết quả | Mã | Lý do |
|---|---|---|---|
| Chưa phân loại có phải dịch vụ điện tử | `needs_review` | `ESS_CLASSIFICATION_UNKNOWN` | Not known whether the supply is an electronically supplied service. |
| Không phải dịch vụ điện tử | `unsupported` | `NOT_ESS` | The supply is not an electronically supplied service. |
| Gọi API mà gói không coi là dịch vụ điện tử | `unsupported` | `NOT_ELECTRONIC_SERVICE` | The rule pack does not treat API, data or AI services as electronically supplied. |
| Hàng hoá hoặc loại cung cấp khác | `unsupported` | `SUPPLY_TYPE_NOT_SUPPORTED` | Supply type outside the MVP scope (electronically supplied services only). |
| Bên mua ngoài EU | `unsupported` | `CUSTOMER_OUTSIDE_EU_NOT_SUPPORTED` | Customer outside the EU: not supported. |
| Bên bán có nhiều cơ sở kinh doanh | `unsupported` | `MULTIPLE_ESTABLISHMENTS_NOT_SUPPORTED` | Supplier with more than one establishment: not supported. |
| Không có RulePack cho nước cần dùng | `unsupported` | `NO_RULE_PACK` | No rule pack in force for a country the decision needs. |
| RulePack còn là bản nháp | `needs_review` | `RULE_PACK_NOT_ACTIVE` | The rule pack is a draft, not active. |

## Tiền và tỷ giá

| Tình huống | Kết quả | Mã | Lý do |
|---|---|---|---|
| Chưa có tỷ giá sang tiền khai thuế | `calculated` | `FX_PENDING` | No exchange rate given: conversion to the tax currency happens when the document is issued. |
| Người bán chọn tỷ giá theo thuế thu nhập | `needs_review` | `FX_INCOME_TAX_METHOD_NOT_SUPPORTED` | The seller chose the income-tax exchange-rate method; the rule pack has no field for it yet. |
| Hoá đơn lập trước tax point | `needs_review` | `FX_INVOICE_BEFORE_TAX_POINT_RULE_MISSING` | Invoice issued before the tax point; the rule pack has no field for that date rule yet. |
| Trả bằng crypto mà không có định giá | `needs_review` | `VALUATION_MISSING` | Paid in a crypto-asset but no valuation in fiat money was given. |
| Báo giá với định giá tạm | `calculated` | `PROVISIONAL_VALUATION` | Quote: crypto consideration valued provisionally at quote time, not at the tax point. |

## Nền tảng (Điều 9a)

| Tình huống | Kết quả | Mã | Lý do |
|---|---|---|---|
| Chỉ xử lý thanh toán (facilitator x402, PSP) | `calculated` | `PLATFORM_PAYMENT_ONLY` | The platform only processes payments: Article 9a does not apply, direct sale. |
| Nền tảng thu tiền / giao dịch vụ / đặt điều khoản: nền tảng là bên cung cấp | `calculated` | `PLATFORM_CONTROLS_SUPPLY` | The platform authorises the charge or the delivery, or sets the general terms: it is the supplier and cannot designate another. |
| Bên bán được ghi rõ trên chứng từ và trong hợp đồng | `calculated` | `PLATFORM_PROVIDER_INDICATED` | The provider is explicitly indicated on the customer's documents and in the contracts: the provider is the supplier. |
| Chặng bên bán → nền tảng ngoài EU | `unsupported` | `CUSTOMER_OUTSIDE_EU_NOT_SUPPORTED` | Customer outside the EU: not supported. |

## RulePack đang `active`

Không có. Chưa có profile nào được kích hoạt trong `knowledge/profiles`, nên với dữ liệu thật máy thuế chưa trả `calculated` cho nước nào.

Danh mục mã đầy đủ: `packages/core/CODES.md`.

Phạm vi MVP chưa được tax adviser ký duyệt
