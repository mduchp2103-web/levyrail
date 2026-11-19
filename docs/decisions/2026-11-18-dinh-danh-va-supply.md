# Quyết định: định danh chuẩn (CAIP, ISO 4217) và asset registry (18/11/2026)

Phiên (1), brief 11 v2. File này sẽ được bổ sung ở các PR sau (Supply – Allocation – Payment – Settlement – Payout, quote, determination).

## 1. Nguồn đã đọc (ngày đọc: 18/11/2026)

| Chuẩn                              | Nguồn chính thức                                                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| CAIP-2 (mạng)                      | https://github.com/ChainAgnostic/CAIPs/blob/main/CAIPs/caip-2.md                                                                     |
| CAIP-10 (tài khoản/ví)             | https://github.com/ChainAgnostic/CAIPs/blob/main/CAIPs/caip-10.md                                                                    |
| CAIP-19 (tài sản)                  | https://github.com/ChainAgnostic/CAIPs/blob/main/CAIPs/caip-19.md                                                                    |
| CAIP-20 (tài sản gốc theo SLIP-44) | https://github.com/ChainAgnostic/CAIPs/blob/main/CAIPs/caip-20.md                                                                    |
| Hồ sơ `eip155`                     | https://github.com/ChainAgnostic/namespaces/tree/main/eip155 (caip2.md, caip10.md, caip19.md)                                        |
| Hồ sơ `solana`                     | https://github.com/ChainAgnostic/namespaces/tree/main/solana (caip2.md, caip10.md, caip19.md)                                        |
| Hồ sơ `swift` (tiền pháp định)     | https://github.com/ChainAgnostic/namespaces/tree/main/swift (caip2.md, caip19.md)                                                    |
| SLIP-44 (mã coin)                  | https://github.com/satoshilabs/slips/blob/master/slip-0044.md                                                                        |
| ISO 4217 List One                  | https://www.six-group.com/dam/download/financial-information/data-center/iso-currrency/lists/list-one.xml (bản phát hành 17/09/2026) |
| Địa chỉ USDC                       | https://developers.circle.com/stablecoins/usdc-contract-addresses                                                                    |
| Địa chỉ EURC                       | https://developers.circle.com/stablecoins/eurc-contract-addresses                                                                    |

## 2. Cú pháp đã chọn

- **Mạng (CAIP-2):** `namespace:reference`, namespace `[-a-z0-9]{3,8}`, reference `[-_a-zA-Z0-9]{1,32}`. Levyrail chỉ nhận ba namespace:
  - `eip155:<chain id thập phân>`, ví dụ `eip155:8453` (Base), `eip155:84532` (Base Sepolia);
  - `solana:<32 ký tự đầu của genesis hash>`, ví dụ `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` (mainnet);
  - `swift:0` (tiền pháp định, "off-network").
- **Ví (CAIP-10):** `chain_id:address`. EVM: `0x` + 40 chữ số hex; Solana: 32–44 ký tự base58. `swift` không có hồ sơ CAIP-10 nên không nhận.
- **Tài sản (CAIP-19):** `chain_id/asset_namespace:asset_reference`. Levyrail chỉ nhận tài sản thay thế được (không có `token_id`):
  - token ERC-20: `eip155:<id>/erc20:<địa chỉ hợp đồng>` (hồ sơ eip155/caip19.md);
  - token SPL: **`solana:<mạng>/token:<mint>`** – hồ sơ chính thức solana/caip19.md dùng `token:` (không phải `spl:`); ví dụ chính thức chính là USDC mainnet;
  - tài sản gốc: `…/slip44:60` (ETH), `…/slip44:501` (SOL) theo CAIP-20 và SLIP-44;
  - tiền pháp định: `swift:0/iso4217:EUR`.
- **Tiền pháp định:** repo namespaces **có** namespace `swift` chính thức (trạng thái Draft), với hồ sơ CAIP-19 `swift:0/iso4217:<mã>`, mã viết hoa `[A-Z]{3}`, `0` là dùng ngoài mạng SWIFT. Vì vậy đây không phải quy ước riêng của Levyrail; Levyrail chỉ nhận reference `0`. Spec x402 v2 cho phép trường `asset` là mã ISO 4217 khi thanh toán bằng tiền pháp định; connector sẽ đổi mã đó sang dạng `swift:0/iso4217:…`.

## 3. Một dạng chuẩn duy nhất làm khoá

CAIP-10 và CAIP-19 phân biệt hoa thường và **không** bắt buộc chuẩn hoá ("implementers are advised to consider deduplication or canonicalization"). Hồ sơ eip155/caip10.md ghi địa chỉ EVM vốn không phân biệt hoa thường; chữ hoa của EIP-55 chỉ là checksum. Levyrail chọn:

- địa chỉ EVM: **viết thường** trong mọi khoá và cột database (các ví dụ ERC-20 chính thức cũng viết thường); checksum EIP-55 chỉ dùng khi hiển thị;
- địa chỉ Solana (base58) **giữ nguyên**: khác hoa thường là địa chỉ khác;
- mã ISO 4217 viết hoa; chữ thường bị từ chối, không tự sửa.

Code: `packages/assets/src/caip.ts` (`parse…`, `format…`, `is…`, `canonical…`), không dùng thư viện ngoài.

## 4. Asset registry

File `packages/assets/registry/assets.yaml`, phiên bản `2026-11-18.1`. Decimals chỉ lấy từ đây; tài sản lạ → `UnknownAssetError`, không bao giờ đoán. Decimals của tài sản đã công bố không bao giờ đổi (có test giữ danh sách cố định); mọi thay đổi registry tăng `version`. Kiểm: `pnpm --filter @levyrail/assets assets:validate`.

| Tài sản                                                                                                                | `asset_id`                                                                                   | decimals                                        | Nguồn                                                                     | Đã đối chiếu                                                   |
| ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------- |
| USDC trên Base                                                                                                         | `eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913`                               | 6                                               | Circle (địa chỉ; "USDC uses 6 decimal places")                            | có                                                             |
| USDC trên Solana                                                                                                       | `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` | 6                                               | Circle                                                                    | có                                                             |
| USDC trên Base Sepolia (testnet)                                                                                       | `eip155:84532/erc20:0x036cbd53842c5426634e7929541ec2318f3dcf7e`                              | 6                                               | Circle                                                                    | có                                                             |
| EURC trên Base                                                                                                         | `eip155:8453/erc20:0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42`                               | 6                                               | Circle (địa chỉ; "EURC uses 6 decimals")                                  | **có** (brief 09 ghi chưa đối chiếu; nay đã khớp trang Circle) |
| EURC trên Solana                                                                                                       | `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr` | 6                                               | Circle                                                                    | **có**                                                         |
| ETH trên Base                                                                                                          | `eip155:8453/slip44:60`                                                                      | 18                                              | ethereum-lists/chains eip155-8453.json; SLIP-44                           | có                                                             |
| SOL                                                                                                                    | `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/slip44:501`                                         | 9                                               | solana-program/token native_mint.rs ("10^9 lamports in one SOL"); SLIP-44 | có                                                             |
| 18 tiền pháp định ở câu Q05 (EUR, PLN, CZK, DKK, HUF, RON, SEK, GBP, CHF, NOK, AUD, NZD, SGD, JPY, KRW, CAD, INR, USD) | `swift:0/iso4217:<mã>`                                                                       | theo cột CcyMnrUnts (JPY, KRW = 0; còn lại = 2) | ISO 4217 List One (SIX Group)                                             | có                                                             |

Stablecoin có `peg` (mã ISO 4217 + tỷ lệ danh nghĩa dạng chuỗi `"1"`). Peg chỉ là thông tin: định giá thuế luôn qua tỷ giá có nguồn, không giả định 1 USDC = 1 USD.

## 5. Đổi code cũ sang định danh chuẩn (PR B, migration 0006)

- **`@levyrail/money`:** `Asset` là `{ id, decimals }` (bỏ `code`). Bỏ hằng `ASSETS`: decimals chỉ lấy từ asset registry.
- **`transactions`:**
  - `asset_code` (ký hiệu) đổi thành `asset_id` (CAIP-19 dạng chuẩn, có CHECK theo cú pháp chung của CAIP-19);
  - thêm `asset_registry_version` (not null); giữ `asset_decimals`.
  - Dữ liệu cũ:
    - tiền pháp định ánh xạ theo mã ISO và decimals;
    - token chỉ ánh xạ được khi giao dịch là x402 và quan sát đầu tiên ghi `network`;
    - còn lại migration **dừng và liệt kê** từng nhóm dòng không ánh xạ được, không đoán.
- **`identifiers`:**
  - **Vướng đã sửa:** `docs/decisions/2026-11-17-x402.md` ghi rằng khi một ví trả tiền cho hai bên bán, chỉ bên đầu tiên gắn được ví vào khách của mình.
  - Bỏ unique toàn hệ thống `(kind, namespace, value)`; thêm `org_id` (trigger bắt buộc bằng `parties.org_id`, không đổi được); thêm unique `(org_id, kind, namespace, value)`.
  - Row-level security nay lọc thẳng theo `org_id`.
  - Ví (`kind = 'wallet'`): `namespace` là CAIP-2, `value` là địa chỉ dạng chuẩn (có CHECK).
  - Ví cũ có namespace không phải CAIP-2 (ví dụ `base`) làm migration dừng kèm danh sách, không đoán.
- **Connector chung: `levyrail.generic.v2`.**
  - `asset` là chuỗi CAIP-19. Người gửi **không được** khai decimals: gửi object thì báo `invalid`.
  - Tài sản không có trong registry → `invalid`. Thừa chữ số thập phân → `invalid`, không làm tròn.
  - `buyer.wallet` là một chuỗi CAIP-10.
  - Ở CSV, hai cột `asset` và `buyer.wallet` thay cho `asset.code`, `asset.decimals`, `buyer.wallet.namespace`, `buyer.wallet.address`; dùng cột cũ là lỗi cả file, kèm lời chỉ sang v2.
  - **Payload `levyrail.generic.v1` → `invalid`**, lý do "use levyrail.generic.v2". Chưa có khách thật nào gửi v1, nên không cần giai đoạn chuyển tiếp.
- **Connector x402:**
  - tài sản lấy bằng `findByChainAndAddress(network, asset)`; lạ hoặc `testnet: true` → `invalid`;
  - ví bên mua lưu dạng CAIP-10;
  - định dạng sự kiện `levyrail.x402.v1` **không đổi**;
  - `x402/assets.ts` đã xoá.
- **`ingest.ts`:** ghi `asset_id` và `asset_registry_version`; so xung đột theo `asset_id`; refund hay chargeback phải cùng `asset_id` với sale.
- **Scenarios:** `input.transaction.asset` phải là định danh có trong registry.
- **Test quét mã nguồn** (`packages/assets/test/scan.test.ts`): ngoài registry, test/fixture, tài liệu và migration 0006, không file nào chứa địa chỉ hợp đồng token hay decimals của một tài sản cụ thể.

## 6. Supply – Allocation – Payment – Settlement – Payout (PR C, migration 0007)

Sơ đồ bằng chữ (mũi tên là "tham chiếu tới"):

```
supply_events ──► supplies ◄── allocations ──► transactions (payment) ◄── settlements ◄── payout_items ──► payouts
  (fulfilled,     (cái đã bán:    (bao nhiêu của     (tiền khách trả:         (tiền đã về:       (settlement nào     (tiền chuyển
   cancelled,      một lần gọi     payment trả cho    tài sản + số nguyên     gross, phí, net,    nằm trong lần       về ngân hàng
   adjusted)       API, hay lượng  supply nào)        đơn vị nhỏ nhất)        mức chắc chắn)      chuyển nào)         của bên bán)
                   dùng trong kỳ)
```

- **Supply** là cái đã cung cấp, có tổng giá riêng (`price_minor` + tài sản định giá). Không suy ra từ payment.
- **Payment** là bảng `transactions` sẵn có (sale, refund, chargeback).
- **Allocation** nối payment với supply:
  - Một payment có thể trả cho nhiều supply; một supply có thể được trả bằng nhiều payment.
  - Refund, chargeback là payment riêng, có allocation kiểu `refund` / `chargeback`.
  - Sửa sai bằng một dòng `reversal` trỏ về allocation cũ.
- **Bất biến tiền** (giữ bằng trigger, không chỉ trong code):
  - Với mỗi payment, tổng các allocation trừ các reversal của chúng không bao giờ vượt số tiền payment.
  - Trigger khoá dòng payment trước khi cộng, nên hai lần phân bổ đồng thời không cùng vượt được.
  - Allocation luôn tính bằng tài sản của payment. Nếu supply định giá bằng tài sản khác thì bắt buộc có tỷ giá (`fx_rate_num/den`, `fx_source`, `fx_ref`); cùng tài sản thì cấm có tỷ giá.
- **Settlement:**
  - Mỗi dòng là một lần ghi nhận trạng thái tiền đã về (`reported` → `pending` → `confirmed` → `finalized`), từ facilitator, chain hoặc PSP.
  - `net = gross − fee`.
  - `reversed` phải trỏ về một `confirmed` có thật của cùng payment.
- **Payout:**
  - Lần chuyển tiền về bên bán, gồm các dòng `initiated`, `paid`, `failed`.
  - `payout_items` gắn settlement vào payout.
  - **Sửa theo quyết định của founder ngày 19/11/2026 (migration 0011):** một settlement thuộc tối đa một payout **chưa thất bại**.
    - Một payout là mọi dòng cùng `(org, provider, payout_ref)`; trạng thái của nó là dòng mới nhất.
    - Khi dòng mới nhất là `failed`, settlement được gắn vào payout mới (chuyển lại bằng mã mới).
    - Không gắn thêm được settlement vào một payout đã thất bại.
    - Không gỡ dòng nào: item cũ vẫn giữ làm lịch sử.
    - Luật được giữ bằng trigger, có khoá theo settlement để hai lần ghi đồng thời không cùng qua.
- **Ràng buộc chung:** mọi bảng mới chỉ ghi thêm (quyền chỉ SELECT và INSERT; trigger chặn UPDATE, DELETE, TRUNCATE, kể cả với chủ bảng), có row-level security theo `org_id`, và chặn tham chiếu sang dữ liệu của khách khác.

## 7. Quote: facts snapshot, quote, vòng đời, binding (PR D1, migration 0008)

Tên trường theo `@levyrail/contracts` (`Quote`, `QuoteOption`, `QuoteBindOutcome`, `nextQuoteState`) của phiên 2.

**Chuỗi quote → payment → supply → determination cuối → hoá đơn, viết bằng chữ:**

1. Trước khi thanh toán, Levyrail lưu các dữ kiện dùng để tính (`facts_snapshots`, khoá là sha256 của JCS nội dung).
2. Levyrail phát hành một quote (`tax_quotes`), phủ mọi phần tử `accepts[]` (`tax_quote_options`, mỗi phần tử một dòng).
3. Agent ký đúng `amount_atomic` của một option và trả tiền; tiền đó thành một payment (`transactions`).
4. `bindQuote` so payment với quote. Mọi lần thử đều được ghi vào `quote_bindings`; nếu khớp thì vòng đời sang `bound`.
5. Supply thật được ghi (`supplies`) và nối với payment bằng `allocations`.
6. Determination cuối (PR D2) được tính lại theo supply thật và tax point, rồi trỏ về quote (`quote_id`), payment và supply. Nếu lệch với quote thì điều chỉnh, không sửa quote.
7. Hoá đơn được lập từ determination cuối.

Từ hoá đơn, có thể đi ngược về từng bước, và tái lập được cả hai phép tính: phép tính trong quote từ facts snapshot, và determination cuối từ supply.

**Hai phía tiền tách nhau:**

- **Phía thanh toán:** tài sản (`asset_id`), số nguyên `amount_atomic`, cùng `net` và `tax` theo đơn vị lớn của tài sản đó.
- **Phía thuế:** tiền khai thuế, cơ sở tính thuế, tiền thuế chính xác, tỷ giá (`fx`), định giá (`valuation`) và mã chính sách làm tròn.
- Database kiểm `amount_atomic / 10^decimals = net + tax` **chính xác**, bằng nhân chéo, không chia.
- Mọi option của một quote dùng chung thuế suất, tiền khai thuế và chính sách làm tròn (cùng nơi đánh thuế). Contracts ghi các giá trị này theo từng option; `recordQuote` kiểm rằng chúng giống nhau.

**Bảng chuyển trạng thái** (`quote_events`, kiểm bằng trigger, khoá theo quote):

| Từ                              | Được sang                                                              |
| ------------------------------- | ---------------------------------------------------------------------- |
| (chưa có)                       | `created`                                                              |
| `created`                       | `validated`, `voided`                                                  |
| `validated`                     | `issued`, `voided`                                                     |
| `issued`                        | `bound`, `expired`, `voided`                                           |
| `bound`                         | `bound` (chỉ `multi_use`, tối đa `max_uses` lần), `consumed`, `voided` |
| `consumed`, `expired`, `voided` | (cuối, không đi đâu nữa)                                               |

**Binding:**

- Thứ tự kiểm giống `bindQuote` của contracts: tài sản → `pay_to` → số tiền → facts snapshot → vòng đời (hết hạn, đã dùng).
- Kết quả là một trong `bound`, `expired`, `amount_mismatch`, `asset_mismatch`, `pay_to_mismatch`, `already_bound`, `snapshot_mismatch`.
- Trigger bảo đảm quote `single_use` có tối đa một binding `bound`, và chỉ bind được khi quote đang `issued` (hoặc `bound` với `multi_use`) và chưa hết hạn.
- `bindQuote` khoá theo quote (advisory lock), nên hai kết nối dùng cùng một quote đồng thời chỉ có một lần `bound`.

Các hàm `recordQuote`, `bindQuote`, `expireQuotes`, `voidQuote` đều tất định và nhận `now` từ ngoài. Token TaxProfile không bao giờ được lưu, chỉ lưu sha256 của nó (`tax_profile_ref`).

## 8. Determination V2.1 và cài đặt thuế của bên bán (PR D2, migration 0009)

**`tax_determinations` theo cấu trúc V2.1.**

- Bảng chưa có code nào ghi; migration dừng nếu bảng có dữ liệu.
- `basis`:
  - `quote`: tính trước khi thanh toán, cho một quote; bắt buộc có `quote_id`.
  - `final`: tính theo supply thật và tax point; bắt buộc có `supply_id` hoặc `transaction_id`.
- **Trạng thái và số tiền:**
  - `status = calculated` ⇔ mọi cột số tiền (thuế suất, cơ sở tính thuế, tiền thuế, tiền thuế theo tiền khai thuế, các mã tiền) đều có giá trị.
  - Mọi trạng thái khác (`needs_review`, `pending_validation`, `unsupported`) thì mọi cột số tiền đều null.
- **Sửa kết quả:** thêm dòng mới có `supersedes_id`. Dòng cũ giữ nguyên, và mỗi dòng chỉ bị thay một lần.
- Row-level security nay theo `org_id` của chính determination, vì `transaction_id` có thể trống. Trigger chặn liên kết sang khách khác.
- `packages/db` nay dùng `uuidv7` của `@levyrail/contracts`; bản riêng `src/uuid.ts` đã bỏ.

**`tax_settings`: hai trục thời gian, chỉ ghi thêm.**

- Hai trục là `valid_from` / `valid_to` (khi nào áp dụng) và `recorded_at` (khi nào Levyrail biết).
- `getTaxSettingAt(db, org, kind, jurisdiction, at, knownAt)` trả giá trị đúng tại `at`, theo những gì đã biết tại `knownAt`. Đổi cài đặt sau này không làm đổi câu trả lời cho một `knownAt` trước đó.
- Cài đặt cho một nước thắng cài đặt "mọi nơi".
- `fx_method`:
  - giá trị: `{ method: "default" | "ecb_elected" | "income_tax_method", elected_from }`;
  - ví dụ Ba Lan: NBP là mặc định, có thể chọn ECB, hoặc theo quy tắc thuế thu nhập;
  - ràng buộc luật (ví dụ thời gian tối thiểu phải giữ lựa chọn) **không** viết cứng ở đây; máy thuế đọc từ RulePack.
- `fallback_policy`:
  - giá trị kiểm bằng `FallbackPolicy` của contracts;
  - chưa có dòng nào thì mặc định là chặn (`{ policy_ref: "default-block", rules: [] }`), không bao giờ "bán giá chưa thuế".
- `eu_b2c_destination_election` và `quote_policy` chưa có schema ở contracts, nên tạm nhận một object JSON bất kỳ. Sẽ thêm kiểm tra khi contracts có schema.
