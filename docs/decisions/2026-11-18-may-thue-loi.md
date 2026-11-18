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

Các bước `EU-PROC-PLATFORM-*` đã khai báo nhưng chỉ được dùng ở PR C. Danh mục mã đầy đủ nằm ở `packages/core/src/codes.ts` (sẽ sinh `packages/core/CODES.md` ở PR B).

## Chỗ khác brief hoặc V2.1 và lý do

- **`agent_evidence`**: brief vừa nói "chỉ ghi nhận", vừa nói "có agent (`agent_id` hoặc `agent_evidence`) thì mandate phải hợp lệ", và có test thuộc tính "thêm/bớt `agent_evidence` không đổi kết quả". Ba điều này mâu thuẫn khi bên mua ràng buộc bằng `tax_profile` mà không có mandate. Tôi làm theo hướng **thận trọng hơn**: `agent_evidence` không bao giờ tạo ra business, nhưng có thể khiến máy thuế đòi mandate, tức chỉ có thể đẩy kết quả từ business sang `needs_review`, không bao giờ ngược lại. Test thuộc tính chạy trên các trường hợp nhất quán với điều này. **Cần founder xác nhận.**
- Một mã VAT `valid` mà gói không liệt kê `validated_vat_id` trong `b2b.business_proof` → `needs_review` (`VAT_ID_PROOF_NOT_ACCEPTED`).

## Tình huống `needs_review` vì RulePack còn thiếu trường

(Để brief knowledge sau bổ sung; danh sách đầy đủ hơn ở PR B.)

- Ngưỡng miễn thuế doanh nghiệp nhỏ trong nước: chưa có trường, ngoài phạm vi (`unsupported` ở mức phạm vi).
