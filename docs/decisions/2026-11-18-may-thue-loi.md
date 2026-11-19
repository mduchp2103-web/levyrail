# 2026-11-18 – Máy thuế lõi V2.1 (`packages/core`)

Máy thuế là **hàm thuần, tất định**: nhận facts + RulePack + trạng thái ngưỡng, trả kết quả. Nó không gọi VIES, FX, database hay mạng, không đọc đồng hồ, không sinh số ngẫu nhiên hay id. Thiếu hoặc mâu thuẫn → `needs_review` / `pending_validation`; ngoài phạm vi → `unsupported` kèm mã lý do. **Không bao giờ đoán, không fallback im lặng.**

Phạm vi: dịch vụ cung cấp bằng điện tử; bên bán có **một** cơ sở kinh doanh (trong hay ngoài EU); bên mua ở trong EU.

## PR A – Liability Engine

### Gói luật dùng cho quy tắc chung (Q09, Q10, Q13, Q14)

Bên bán ở EU → gói của nước bên bán. Bên bán ngoài EU → gói của nước ứng viên của bên mua (nước của mã VAT, hoặc nước duy nhất mà bằng chứng chỉ tới). Không có nước ứng viên duy nhất → `needs_review` (`CUSTOMER_COUNTRY_UNDETERMINED`).

### Trạng thái bên mua (audit P1-05)

Mã VAT hợp lệ trong VIES **chưa đủ**. Phải có ràng buộc mã đó với bên mua thật:

- `tax_profile`: hồ sơ `active`, mã VAT của hồ sơ trùng mã đã kiểm (bỏ dấu cách, dấu chấm, gạch nối, chữ thường; `EL` = `GR`). Nếu có agent (`agent_id` **hoặc** `agent_evidence`), mandate phải `active`, còn hiệu lực tại `tax_point`, cho phép `supply.action`, và chưa vượt `spend_limit`.
- `customer_account`: bên bán xác nhận mã thuộc chủ tài khoản.
- `none` → `needs_review`.

Ví, chữ ký ví, agent, mandate **không bao giờ** tự tạo ra business.

`spent_in_period` là tổng đã chi trong kỳ **gồm cả giao dịch này**, do nơi gọi tính. Có `spend_limit` mà thiếu `spent_in_period` hoặc khác tiền tệ → `needs_review` (`MANDATE_SPEND_UNVERIFIABLE`): không quy đổi trong máy thuế.

### Bằng chứng vị trí (Điều 24b, 24f)

Chỉ đếm loại có trong `evidence.accepted`. Mỗi loại tính **một lần cho mỗi nước**. Cần ít nhất `evidence.min_items` loại khác nhau cùng chỉ một nước. Bên bán ở EU và `reduced_evidence_threshold = below` → dùng `evidence.reduced_min_items`. Mâu thuẫn: `use_majority` → nước có nhiều loại nhất (hoà → `needs_review`), và nước đó vẫn phải đủ số tối thiểu; mọi giá trị khác → `needs_review`.

### Bảng quyết định (X = nước bên bán, Y = nước bên mua trong EU)

| Bên bán  | Bên mua         | Điều kiện                                                                                                                                                     | Nơi cung cấp | Bên chịu thuế          | Cơ chế         |
| -------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ---------------------- | -------------- |
| EU, X    | business, Y = X | –                                                                                                                                                             | X            | `seller`               | standard       |
| EU, X    | business, Y ≠ X | gói X `place_of_supply.b2b = customer_location`; gói Y `b2b.reverse_charge = true`                                                                            | Y            | `reverse_charge_buyer` | reverse_charge |
| ngoài EU | business, Y     | gói Y `place_of_supply.b2b = customer_location`, `b2b.reverse_charge = true`                                                                                  | Y            | `reverse_charge_buyer` | reverse_charge |
| EU, X    | consumer, Y = X | –                                                                                                                                                             | X            | `seller`               | standard       |
| EU, X    | consumer, Y ≠ X | gói X `place_of_supply.b2c = customer_location` và (đã chọn nơi người mua hiệu lực tại `tax_point`, hoặc ngưỡng `exceeded`, hoặc `small_seller_scope = none`) | Y            | `seller`               | standard       |
| EU, X    | consumer, Y ≠ X | như trên, ngưỡng `below`, `small_seller_scope = eu_supplier_single_member_state`, một cơ sở (Điều 59c)                                                        | X            | `seller`               | standard       |
| EU, X    | consumer, Y ≠ X | ngưỡng `unknown`, hoặc `small_seller_scope` là `other` / `all_suppliers`                                                                                      | –            | –                      | `needs_review` |
| ngoài EU | consumer, Y     | gói Y `place_of_supply.b2c = customer_location`                                                                                                               | Y            | `seller`               | standard       |

Gói ghi `supplier_location` → nơi cung cấp X (bên bán ngoài EU thì `unsupported`). `other` → `needs_review`. Gói Y `b2b.reverse_charge = false` → `needs_review`.

### Dịch vụ điện tử

`ess_classification.value` phải là `ess` (`unknown` → `needs_review`, `not_ess` → `unsupported`). Với `api_call`, `data_feed`, `ai_service`, gói **nơi cung cấp** còn phải có `tax.api_data_ai_services_are_electronic = true`. Gọi API không mặc nhiên là dịch vụ điện tử (P1-02).

### Gói luật

Thiếu gói, hoặc gói không có hiệu lực vào ngày `tax_point` → `unsupported` (`NO_RULE_PACK:<nước>`). Gói `draft` → `needs_review` (`RULE_PACK_NOT_ACTIVE:<nước>`): gói chưa duyệt không bao giờ cho ra kết quả. Giá trị `needs_review` → `needs_review` (`RULE_VALUE_NEEDS_REVIEW:<nước>.<đường dẫn>`); sai kiểu → `RULE_VALUE_INVALID:<nước>.<đường dẫn>`.

## PR B – Tax Determination

- **Thuế suất** lấy từ gói nơi cung cấp: `tax.electronic_services_rate`, hoặc `tax.digital_reduced_rate` khi loại cung cấp nằm trong `tax.digital_reduced_rate_items` (`e_book` → `e_books`, `e_newspaper` → `e_newspapers`, `e_periodical` → `e_periodicals`, `audiobook` → `audiobooks`, `database_access` → `databases`). Thiếu là `needs_review`, **không bao giờ** lấy thuế suất chuẩn thay. Thuế suất ngoài khoảng [0, 1) → `RATE_INVALID`.
- **Phía thanh toán**, chính xác bằng phân số: `value = amount_atomic / 10^decimals`. Giá chưa gồm thuế: `net = value`, `tax = value × rate` (thuế cộng thêm, như V2.1 Phụ lục D: net 20 000 → tax 4 600). Giá đã gồm thuế: `net = value ÷ (1 + rate)`, `tax = value − net`. Reverse charge: `tax = 0`, `net = value`.
- **Định giá crypto**: cần `valuation` của đúng tài sản đã trả. Gói phải ghi `like_money` và `rate_at_tax_point`. `final` đòi `as_of` = `tax_point`; `quote` cho phép định giá tạm (`PROVISIONAL_VALUATION`). Stablecoin: `depeg = rate − parity`, chính xác.
- **Tỷ giá** (P1-01): `default` → nguồn của gói (`fx.invoice.source`, chỉ ECB hoặc NBP); `ecb_elected` → chỉ khi gói cho phép và lựa chọn có hiệu lực tại `tax_point`; `income_tax_method` → `needs_review`. Ngày neo là ngày của `tax_point`; hoá đơn lập trước đó → `needs_review`. `previous_business_day` → `rate_date` < ngày neo (ngày lễ khiến tỷ giá lùi nhiều ngày vẫn hợp lệ: nơi gọi, tức gói `fx`, chứng minh đó là tỷ giá công bố gần nhất); `tax_point_day` → `rate_date` = ngày neo. Không có tỷ giá → vẫn `calculated`, ghi `FX_PENDING`, hai số tiền theo tiền khai thuế để `null`.
- **Không làm tròn** trong máy thuế; output mang `rounding_policy_id` = `rule_id` của `rounding.invoice.mode`. Làm tròn chỉ ở tổng hoá đơn/tờ khai bằng `roundToScale`.
- **EN 16931**: `standard`/`reduced` → `S`; `reverse_charge` → `AE` + `VATEX-EU-AE`; khai báo sẵn `Z`, `E`, `K`, `G`, `O`. Nguồn: danh sách mã chính thức của Uỷ ban châu Âu, phiên bản v18 (dùng từ 15/11/2026), cùng bản mà `packages/contracts/src/en16931.ts` sinh ra từ file gốc.
- `status ≠ calculated` → mọi số tiền `null`. Danh mục mã nằm ở `packages/core/CODES.md`, sinh bằng `pnpm --filter @levyrail/core core:codes`, có test so với bản sinh lại.

### Đối chiếu với `TaxDetermination` của `@levyrail/contracts`

Phiên 2 đã đưa `@levyrail/contracts` lên `main`. Những trường chung được đặt **trùng tên và trùng nghĩa**: `determination_id`, `basis`, `quote_id`, `payment_ref`, `supply_id`, `status`, `jurisdiction`, `mechanism` (cùng enum, tách `reduced` khỏi `standard`), `vat_category`, `exemption_reason_code` (thay cho object `en16931` của brief), `review_reasons`, `rounding_policy_id`.

Không đổi tên những chỗ **cùng tên nhưng khác nghĩa**:

| Máy thuế (`packages/core`)                     | contracts `TaxDetermination`                                       |
| ---------------------------------------------- | ------------------------------------------------------------------ |
| `tax_side.taxable_base_tax_currency`           | `tax.taxable_base` (tiền khai thuế)                                |
| `tax_side.tax_amount_tax_currency`             | `tax.tax_amount`                                                   |
| `tax_side.taxable_base`, `tax_side.tax_amount` | không có: theo tiền định giá                                       |
| `rate`                                         | `tax.rate`                                                         |
| `status = calculated`                          | `status = final` (contracts chỉ có bản cuối, sau khi lập chứng từ) |

Việc chuyển từ output máy thuế sang contracts (kèm `determined_at`, `supersedes_id`) thuộc lớp gọi máy thuế, vì máy thuế không đọc đồng hồ.

### Quyết định của founder (18/11/2026)

Brief ghi thuộc tính "`net + tax = value` chính xác", mâu thuẫn với công thức của chính brief khi giá chưa gồm thuế. Founder chọn **tách theo loại giá**: giá đã gồm thuế thì `net + tax = value`; giá chưa gồm thuế thì `net = value` và `tax = value × rate`. Test thuộc tính kiểm cả hai, chính xác.

## PR C – Nền tảng bán dịch vụ điện tử: Điều 9a QĐ 282/2011

**Không phải chuyện 2028.** Điều 9a áp dụng từ 1/1/2015: nền tảng (giao diện, cổng, kho ứng dụng) tham gia cung cấp dịch vụ điện tử được **suy đoán là bên cung cấp**, trừ khi đủ điều kiện ngược lại. ViDA 2028 chỉ mở rộng cho lưu trú ngắn hạn và vận tải hành khách.

Thủ tục, đọc đúng thứ tự chữ của Điều 9a trong bản chụp đã pin (dòng 261):

1. `only_payment_processing` → Điều 9a **không áp** (khoản 3), xử lý như bán trực tiếp. Facilitator x402 và PSP thuộc nhánh này. (`EU-PROC-PLATFORM-PAYMENT-ONLY`)
2. `authorises_charge` hoặc `authorises_delivery` hoặc `sets_general_terms` → nền tảng **là** bên cung cấp, không được chỉ định người khác, kể cả khi bên bán có được ghi rõ (khoản 1, đoạn ba). (`EU-PROC-PLATFORM-CANNOT-DESIGNATE`)
3. Ngược lại, bên bán được ghi rõ **cả** trên chứng từ cho khách (điểm a, b) **và** trong hợp đồng → bên bán là bên cung cấp. (`EU-PROC-PLATFORM-PROVIDER-INDICATED`)
4. Còn lại → nền tảng là bên cung cấp (suy đoán). (`EU-PROC-PLATFORM-PRESUMED-SUPPLIER`)

Cơ sở chung: Chỉ thị Điều 28 (`EU-PROC-PLATFORM-COMMISSIONAIRE`).

Nền tảng là bên cung cấp → hai chặng, `supply_chain` ghi cả hai và chặng đã tính:

- `perspective = platform`: nền tảng → bên mua, chạy thủ tục PR A/B với nền tảng là bên bán, trạng thái ngưỡng `obligations.platform` (thiếu → `needs_review`), `liability.role = deemed_supplier`.
- `perspective = supplier`: bên bán → nền tảng, B2B. Nền tảng là bên mua, ràng buộc `customer_account` theo hợp đồng, và mã VAT của nền tảng phải đã kiểm. Nền tảng ngoài EU → `unsupported`.

Gói của **nơi cung cấp** của chặng đã tính phải có `registration.platform_deemed_supplier_services = true`; `false` hoặc `needs_review` → `needs_review`.

**Thêm một trường ngoài brief:** `via_platform.platform.vat_id_check` (cùng dạng `check` của bên mua). Brief đòi "mã VAT của nền tảng phải đã kiểm" nhưng input không có chỗ ghi kết quả kiểm. Thiếu trường → `needs_review` (`PLATFORM_VAT_ID_NOT_CHECKED`), không bao giờ coi là đã kiểm.

**Đổi một test của PR A:** test giao dịch qua nền tảng trước đây khẳng định `unsupported` (`PLATFORM_LIABILITY_PENDING`). Brief ghi rõ hành vi đó chỉ áp dụng "trước khi PR C merge", nên PR C thay khẳng định đó bằng hành vi mới và bỏ mã `PLATFORM_LIABILITY_PENDING` khỏi danh mục.

## PR D – Bảng phạm vi (audit P0-06)

`docs/SUPPORT_MATRIX.md` sinh bằng `pnpm --filter @levyrail/core core:support-matrix` từ `SUPPORT_MATRIX` trong `packages/core/src/support-matrix.ts`. Mỗi dòng (tình huống, kết quả, mã) được test **chạy lại trên máy thuế thật**, nên bảng không thể nói sai so với code. Danh sách RulePack `active` đọc từ `knowledge/profiles` (hiện chưa có). Dòng cuối: "Phạm vi MVP chưa được tax adviser ký duyệt", giữ cho tới khi founder sửa. Mọi tuyên bố phạm vi trong tài liệu và marketing phải dẫn file này.

## Bước thủ tục EU (`EU-PROC-*`)

Đọc từ bản chụp đã pin (nguồn trong `knowledge/sources/EU.yaml`):

- Chỉ thị: `knowledge/snapshots/eu-vat-directive/f632b4b2….txt`
- QĐ thực thi 282/2011: `knowledge/snapshots/eu-vat-implementing-regulation/4e7be8d9….txt`

| rule_id                                      | Điều luật                            | Đường dẫn chính thức                               | Dòng trong bản chụp |
| -------------------------------------------- | ------------------------------------ | -------------------------------------------------- | ------------------- |
| `EU-PROC-ESS-DEFINITION`                     | QĐ 282/2011 Điều 7                   | https://eur-lex.europa.eu/eli/reg_impl/2011/282/oj | 196                 |
| `EU-PROC-CUSTOMER-TAXABLE-VAT-ID`            | QĐ 282/2011 Điều 18(1)(a)            | như trên                                           | 350                 |
| `EU-PROC-CUSTOMER-NON-TAXABLE-NO-VAT-ID`     | QĐ 282/2011 Điều 18(2)               | như trên                                           | 350                 |
| `EU-PROC-CUSTOMER-LOCATION-EVIDENCE`         | QĐ 282/2011 Điều 24b(d), 24f         | như trên                                           | 413                 |
| `EU-PROC-CUSTOMER-LOCATION-REDUCED-EVIDENCE` | QĐ 282/2011 Điều 24b đoạn hai        | như trên                                           | 413                 |
| `EU-PROC-CUSTOMER-LOCATION-REBUTTAL`         | QĐ 282/2011 Điều 24d                 | như trên                                           | 433                 |
| `EU-PROC-PLACE-B2B`                          | Chỉ thị Điều 44                      | https://eur-lex.europa.eu/eli/dir/2006/112/oj      | 1003                |
| `EU-PROC-PLACE-B2C-ESS`                      | Chỉ thị Điều 58                      | như trên                                           | 1076                |
| `EU-PROC-SMALL-SELLER-THRESHOLD`             | Chỉ thị Điều 59c                     | như trên                                           | 1125                |
| `EU-PROC-REVERSE-CHARGE`                     | Chỉ thị Điều 196                     | như trên                                           | 2205                |
| `EU-PROC-PLATFORM-*`                         | Chỉ thị Điều 28; QĐ 282/2011 Điều 9a | như trên                                           | 879; 261            |

Mỗi bước `EU-PROC-*` xuất hiện trong output của ít nhất một kịch bản test (`packages/core/test/platform.test.ts`). Danh mục mã đầy đủ nằm ở `packages/core/src/codes.ts` (sẽ sinh `packages/core/CODES.md` ở PR B).

## Chỗ khác brief hoặc V2.1 và lý do

- **`agent_evidence`**: brief vừa nói "chỉ ghi nhận", vừa nói "có agent (`agent_id` hoặc `agent_evidence`) thì mandate phải hợp lệ", và có test thuộc tính "thêm/bớt `agent_evidence` không đổi kết quả". Ba điều này mâu thuẫn khi bên mua ràng buộc bằng `tax_profile` mà không có mandate. Tôi làm theo hướng **thận trọng hơn**: `agent_evidence` không bao giờ tạo ra business, nhưng có thể khiến máy thuế đòi mandate, tức chỉ có thể đẩy kết quả từ business sang `needs_review`, không bao giờ ngược lại. Test thuộc tính chạy trên các trường hợp nhất quán với điều này. **Founder đã xác nhận (19/11/2026): giữ nguyên.**
- Một mã VAT `valid` mà gói không liệt kê `validated_vat_id` trong `b2b.business_proof` → `needs_review` (`VAT_ID_PROOF_NOT_ACCEPTED`).

## Tình huống `needs_review` vì RulePack còn thiếu trường

(Để brief knowledge sau bổ sung; danh sách đầy đủ hơn ở PR B.)

- Ngưỡng miễn thuế doanh nghiệp nhỏ trong nước: chưa có trường, ngoài phạm vi (`unsupported` ở mức phạm vi).
