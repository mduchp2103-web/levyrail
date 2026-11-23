# 2026-11-19 – Ba Lan chạy thật và Obligation Engine

Phiên (3), brief 17. File này ghi các quyết định của phiên; mỗi PR thêm một mục.

## 1. Phân xử Ba Lan (PR A)

- Lần A2 (`pl-2026-11-17-a2`) và lần B (`pl-2026-11-18-b`) lệch ở 12 câu. Phiên này chưa tạo lần
  trích xuất nào nên làm người phân xử, theo `knowledge/prompts/adjudicate.md` (`adjudicate-v2`).
- Kết quả: `knowledge/runs/PL/adjudication-pl-2026-11-19.yaml` – 6 câu chọn B, 3 câu chọn A, 3 câu
  trả lời mới (Q13, Q17, Q33), **không câu nào `unresolved`**.
- Trả lời mới được kiểm như một lần chạy: `pnpm knowledge:verify-run` nay nhận cả file phân xử
  (nhận ra qua khoá `adjudication_id`), kiểm câu hỏi có áp dụng, không trùng, và mỗi trả lời mới
  điền đủ `fields`, trích dẫn có nguyên văn trong bản chụp đã pin.
- Hai trích dẫn mới lấy từ trang biznes.gov.pl (nguồn bậc 2, đã pin): tên hệ thống VIES (Q13) và
  tên file JPK_V7M / JPK_V7K (Q33), vì luật VAT không gọi tên chúng.
- Mọi câu phân xử chỉ dựa vào bản chụp đã pin; **chưa có người duyệt chuyên môn**.

## 2. Hồ sơ, RulePack và kích hoạt Ba Lan (PR B)

- `pnpm knowledge:build-profile PL --runs pl-2026-11-17-a2 pl-2026-11-18-b --adjudication
knowledge/runs/PL/adjudication-pl-2026-11-19.yaml` → `knowledge/profiles/PL/2026-11-19.1.yaml`:
  37 câu trả lời, 5 câu mở (Q14, Q30, Q36, Q37, Q42 – cả hai lần đều `not_found`).
- **Thứ tự đúng là build → activate → compile**: bộ biên dịch ghi trạng thái của hồ sơ vào
  `meta.status`, và file RulePack không bao giờ bị ghi đè, nên biên dịch trước khi kích hoạt sẽ
  khoá phiên bản ở `draft`. RulePack `knowledge/rulepacks/PL/2026-11-19.1.json`, biên dịch hai lần
  cùng `content_hash` `3af8add9…ba390`.
- **Câu mở trong hồ sơ `active`.** Luật kích hoạt (2026-11-17, mục 5) đòi đủ mọi câu. Brief 17 lại
  đòi kích hoạt Ba Lan và để câu `not_found` ở cả hai lần thành `needs_review`. Để không nới luật
  mặc định (và không sửa test hiện có), thêm lựa chọn **tường minh** `knowledge:activate <hồ sơ>
--accept-open`: chỉ chấp nhận câu mở đã "chốt" (`kind: not_found` hoặc `unresolved`), không bao
  giờ câu còn chờ phân xử (`pending`); hồ sơ ghi `open_questions_accepted: true` để
  `knowledge:validate` hiểu. Mỗi câu mở trong hồ sơ nay có `kind`.
- **Kiểm hồ sơ theo `fields`**: từ extract-v2, `value` là câu trả lời bằng chữ; hồ sơ được kiểm
  bằng `fields` (như `verify-run`), không còn đòi `value` đúng `answer_type`.
- **Quản trị**: kích hoạt với ghi chú "hai lần trích xuất độc lập + phân xử; **chưa có người duyệt
  chuyên môn**" (founder quyết định không có cố vấn thuế trong lúc build). Trường riêng
  `meta.review` sẽ có ở PR E.
- **Câu hỏi cho founder – `evidence.accepted`**: cả hai lần đều ghi danh sách bằng chứng có `other`
  vì Điều 24f QĐ 282/2011 là danh sách mở ("in particular", điểm (f) "other commercially relevant
  information"). Quyết định 2026-11-17 mục 7 và test hiện có biên dịch mọi danh sách chứa `other`
  thành `needs_review`, nên **mọi giao dịch B2C có nơi cung cấp xác định qua gói Ba Lan đều trả
  `needs_review`** (`RULE_VALUE_NEEDS_REVIEW:PL.evidence.accepted`). Tôi không đổi bộ biên dịch
  (luật 6). Đề xuất: với riêng trường này, `other` là một loại bằng chứng hợp lệ (trùng kiểu
  `other` trong `EVIDENCE_KINDS` của máy thuế), nên biên dịch thành `ok`; nhưng các danh sách khác
  (ví dụ `tax.digital_reduced_rate_items`, nơi `other` che một thuế suất 8 % khác) phải giữ
  `needs_review`. Cần founder đồng ý trước khi làm.
- **`knowledge:validate` kiểm hồ sơ chỉ khi catalog nguồn hợp lệ.** Hồ sơ trích dẫn nguồn trong
  catalog; với catalog hỏng, mọi trích dẫn bị báo "unknown source", che mất lỗi thật. Test
  "reports problems with file and field" (viết khi repo chưa có hồ sơ nào) nhờ đó vẫn đúng như cũ;
  test không bị sửa.

## 3. Golden case Ba Lan và 52 tình huống (PR C)

- `packages/core/test/golden/pl/*.yaml`: 21 case, chạy qua `determineLiability` và `determineTax`
  với **RulePack Ba Lan thật** (`packages/core/test/golden.test.ts`). Kết quả mong đợi tính tay từ
  luật (điều khoản trong bản chụp đã pin), số tiền là phân số chính xác, không làm tròn.
- **`engine_gap`**: khi luật cho kết quả nhưng RulePack hoặc máy thuế chưa đủ để tính, case ghi
  lại cả kết quả theo luật lẫn lý do dừng và câu hỏi. Test kiểm máy thuế dừng **đúng** lý do đó
  (không bao giờ ra số sai). Lấp xong chỗ trống thì xoá `engine_gap`, test tự kiểm `expected`.
  Không sửa `expected` cho khớp máy thuế.
- 14 case khớp luật ngay lần đầu (B2B nội địa, giá gồm/không gồm thuế, PLN/EUR/USD, NBP mặc định,
  ECB đã chọn, ngày lễ, tỷ giá sai ngày, reverse charge cho bên bán ngoài EU, chặng bên bán →
  nền tảng theo Điều 9a, USDC, mã VAT không ràng buộc / khác hồ sơ, VIES không trả lời).
  7 case là `engine_gap`: 5 B2C (`evidence.accepted`), sách điện tử 5 % (`digital_reduced_rate_items`),
  hoá đơn trước tax point (chờ `fx_date_anchor`, PR E).
- 52 tình huống `scenarios/PL/` **tách ra PR riêng, để mở**: test
  `packages/scenarios/test/scenarios.test.ts` ("reports 0 scenarios") khẳng định repo không có tình
  huống nào, nên thêm tình huống thì test đỏ. Không sửa test (luật 6): founder quyết.

## 4. Obligation Engine thuần (PR D)

`packages/core/src/obligations/`: không database, không đồng hồ. Phiên 1 lưu các dòng và cộng.

- **`countableEntries(determination, facts, sellerPack, event)`** trả các dòng cần cộng:
  - `eu_59c_b2c_cross_border` (`EU-OBL-59C-COUNT`, Chỉ thị Điều 59c(1)): dịch vụ điện tử cho người
    không chịu thuế ở **nước thành viên khác**, bên bán chỉ có cơ sở ở **một** nước; giá trị
    **không gồm VAT**.
  - `eu_24b_reduced_evidence` (`EU-OBL-24B-COUNT`, QĐ 282/2011 Điều 24b đoạn 2–3): mọi dịch vụ
    thuộc Điều 24b(d) (B2C trong EU, kể cả nội địa) từ cơ sở ở một nước thành viên, không gồm VAT.
  - Hoàn tiền (`{ kind: "refund", refunded_atomic }`) → dòng `reverse` âm, theo tỷ lệ phần hoàn
    (`EU-OBL-REVERSE`, Chỉ thị Điều 90(1)). Bán rồi hoàn đủ (một hay nhiều lần) cộng lại đúng 0.
  - Không cộng (kèm lý do): B2B, chặng bên bán → nền tảng, `needs_review`/`unsupported`/
    `pending_validation`, bên bán ngoài EU, khách ngoài EU; nội địa không cộng vào 59c.
- **Tiền tệ của bộ đếm – không bao giờ tự chọn tỷ giá.** Luật Ba Lan Điều 28k khoản 2 điểm 3 tự
  ghi ngưỡng bằng złoty: **42 000 zł** cho bên bán chỉ có cơ sở ở Ba Lan; RulePack Ba Lan có
  `thresholds.small_seller_local = 42000`. Vậy bộ đếm 59c của bên bán Ba Lan giữ bằng **PLN**, lấy
  số tiền chưa thuế đã quy đổi theo Điều 31a trong chính determination. Nước dùng EUR giữ EUR. Số
  tiền không có sẵn bằng tiền của bộ đếm → `needs_review` (`OBLIGATION_CONVERSION_MISSING`).
- **Ngưỡng €100 000 (Điều 24b) bằng tiền nội tệ** phải quy theo tỷ giá ECB ngày thông qua QĐ
  2017/2459 (Điều 24b đoạn cuối). RulePack chưa có trường này → bộ đếm 24b của bên bán không dùng
  EUR trả `needs_review` (`OBLIGATION_LOCAL_THRESHOLD_MISSING:<nước>.evidence.reduced_threshold_local`).
  Brief knowledge sau nên thêm câu hỏi/trường đó.
- **`classifyObligation(totals, threshold)`** (`EU-OBL-CLASSIFY`): `exceeded` khi tổng năm nay
  **hoặc** năm trước **lớn hơn** ngưỡng (bằng ngưỡng là chưa vượt: "does not exceed"); `approaching`
  khi năm nay ≥ 80 %; còn lại `below`; khác tiền tệ → `needs_review`.
- **Vượt giữa năm** (`EU-OBL-59C-MIDYEAR`): Chỉ thị Điều 59c(2) "as of that time"; luật Ba Lan Điều
  28k khoản 3: "począwszy od usługi, w związku ze świadczeniem której przekroczono tę kwotę" – **từ
  chính giao dịch làm vượt ngưỡng**. Vì vậy nơi gọi truyền tổng **đã gồm** giao dịch đang quyết.
- **`forecastCrossing(history, threshold, asOf)`** (`EU-OBL-FORECAST`, không có hiệu lực pháp lý):
  tốc độ trung bình mỗi ngày từ 1/1 tới `asOf`, ngày đầu tiên tổng dự kiến vượt ngưỡng; `null` nếu
  không vượt trước 31/12, chưa có gì, hoặc đã vượt. Tất định.

## 5. Knowledge V2.1 (PR E)

- **Trường mới cho Q27** (`since: 3`, tức extract-v3): `fx_date_anchor` (`tax_point` |
  `invoice_date_if_earlier` | `other`), `income_tax_method_allowed`, `election_min_months`. Câu trả
  lời từ prompt cũ (extract-v2) được phép thiếu các trường này: `verify-run`, `compare` (chỉ so trường
  cả hai lần đều được hỏi) và kiểm hồ sơ (`fields_generation`, mặc định 2) đều theo thế hệ prompt.
- **Kiểu trường `table`**: danh sách bản ghi, mỗi cột có kiểu (`enum` có `other`, `decimal`, `date`,
  …; ô có thể `null`). `compare` so bảng như **tập bản ghi** (khác thứ tự vẫn `agree`; số thập phân
  so bằng phân số, danh sách nước so như tập hợp).
- **RulePack schema 2**: `meta.schema_version: 2`, `meta.review` (`method`, `reviewed_by`,
  `reviewed_at`, `note`; lấy từ khối `review` của hồ sơ), ba giá trị mới `fx.invoice.date_anchor`,
  `fx.invoice.income_tax_method_allowed`, `fx.invoice.election_min_months`. Tương thích ngược: gói
  schema 1 (gói Ba Lan) vẫn hợp lệ; hồ sơ cũ vẫn biên dịch được, giá trị mới thành `needs_review`.
  Tên `compiler_version` giữ `rulepack-compiler-v1` vì test hiện có cố định tên đó; phiên bản đọc từ
  `meta.schema_version`.
- **Máy thuế**: hoá đơn lập trước tax point → đọc `fx.invoice.date_anchor`: `invoice_date_if_earlier`
  → neo tỷ giá vào ngày hoá đơn (`FX_ANCHOR_INVOICE_DATE`); `tax_point` → neo tax point; thiếu,
  `needs_review` hay `other` → vẫn `FX_INVOICE_BEFORE_TAX_POINT_RULE_MISSING` như trước.
- **Prompt `extract-v3`**: file mới `knowledge/prompts/extract-v3.md`; `knowledge:pack` vẫn dùng
  `extract.md` (v2) vì test hiện có cố định `extract-v2`. Không chạy trích xuất mới đêm nay.
- **Chưa làm, chờ founder** (mỗi việc đụng một test hiện có, không được sửa theo luật 6):
  1. Câu hỏi mới Q43–Q45 – test `has exactly Q01..Q42` cố định 42 câu. Bản nháp:
     - Q43 miễn thuế doanh nghiệp nhỏ trong nước: `domestic_small_business_threshold_local`
       (decimal), `applies_to_electronic_services` (boolean), `applies_to_nonresidents` (boolean).
     - Q44 chế độ SME xuyên biên giới (Chỉ thị 2020/285): `eu_sme_scheme_available` (boolean),
       `eu_sme_union_threshold_eur` (decimal), `national_threshold_local` (decimal).
     - Q45 phạm vi hoá đơn điện tử: `einvoicing_scope` (table: `seller` resident/non_resident,
       `buyer` b2b/b2g/b2c, `supply` domestic/cross_border, `obligation` issue/receive/both,
       `from` date, `exceptions` text, `system` text).
  2. Nguồn tỷ giá `national_central_bank` – test "a source the engine does not apply" khẳng định
     gói Ba Lan với nguồn đó trả `FX_SOURCE_NOT_SUPPORTED`.
