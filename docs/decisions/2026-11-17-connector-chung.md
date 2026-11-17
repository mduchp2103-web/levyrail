# 2026-11-17 – Connector chung (JSON/CSV) và khuôn connector

Brief 05. Package mới: `packages/connectors`.

## Đã quyết định

1. **Khuôn chung.** Mọi connector theo interface `Connector` (`id`, `rail`, `observationSource`,
   `capabilities`, `parse`, `normalize`, `evidence`, `correlationKeys`; `reconcile` mới khai báo kiểu).
   Chỉ hàm `ingest` ghi database; connector chỉ đọc và kiểm tra dữ liệu.
2. **Mỗi sự kiện một transaction** (`withOrg`). Lỗi ở một sự kiện không ảnh hưởng sự kiện khác.
   Lỗi cả lô (JSON hỏng, thiếu `schema`, cột CSV lạ hoặc lặp) dừng cả lô trước khi ghi gì.
3. **Sự kiện `invalid` không được ghi** vào `raw_events`. Gửi lại sau khi sửa sẽ được xử lý bình
   thường; gửi lại y nguyên vẫn báo `invalid` (không thành `duplicate`).
4. **`conflict` vẫn ghi `raw_events`** (để có bằng chứng đã nhận gì) nhưng không ghi observation,
   không sửa giao dịch cũ. Gửi lại y nguyên sự kiện đó lần sau sẽ là `duplicate`.
5. **Trường quyết định "cùng nội dung":** tài sản (mã + số chữ số thập phân), số tiền, thời điểm,
   loại, và `refund_of`. Bên mua, bằng chứng, `supply_type` có thể khác giữa các nguồn: không coi là
   xung đột; observation mới không sửa bên mua của giao dịch đã có.
6. **`payload_hash`** = sha256 của JSON chuẩn hoá (khoá xếp thứ tự, bigint ghi dạng chuỗi, số không
   phải số nguyên an toàn bị từ chối). Với CSV, payload là `{cột: ô}` của dòng, mọi ô là chuỗi.
7. **Hoàn tiền.** `refund`/`chargeback` phải trỏ tới một `sale` cùng org, cùng rail, cùng tài sản.
   Tổng các lần hoàn ≤ số tiền gốc; dòng `sale` được khoá (`FOR UPDATE`) khi kiểm để hai lần hoàn
   đồng thời không cùng lọt. Liên kết hoàn → gốc lưu trong `observations.correlation_keys` với khoá
   dành riêng `levyrail.refund_of` (khách không được gửi khoá bắt đầu bằng `levyrail.`).
8. **Thời điểm:** RFC 3339, bắt buộc có `Z` hoặc `±hh:mm`, tối đa mili giây (vì lưu ở mức ms; nhiều
   hơn thì `invalid` thay vì cắt bớt). Ngày không tồn tại (30/2) bị từ chối.
9. **Mã nước:** danh sách 249 mã ISO 3166-1 alpha-2 chính thức, viết hoa. `EL`, `UK`, `EU` bị từ chối.
   `buyer.tax_id.jurisdiction` cũng dùng mã ISO (Hy Lạp là `GR`).
10. **Tài sản đã biết** (`ASSETS` trong `@levyrail/money`): số chữ số thập phân gửi lên phải khớp
    (USDC phải là 6). Tài sản lạ được nhận với `decimals` 0–36.
11. **Chuẩn hoá để so khớp bên mua:** mã thuế bỏ khoảng trắng, dấu chấm, gạch ngang và viết hoa;
    địa chỉ ví EVM (`0x` + 40 hex) viết thường; định dạng ví khác giữ nguyên.
12. **Bên mua:** tìm theo mã thuế → ví → tạo mới. Mã thuế mới ghi `unverified`. Nếu mã thuế và ví trỏ
    tới hai bên khác nhau: dùng bên theo mã thuế, trả cảnh báo. Agent tìm theo (chủ sở hữu, source,
    external_ref); agent bắt buộc có bên mua (bảng `agents` cần `owner_party_id`).
13. **CSV:** RFC 4180; số dòng là dòng vật lý nơi bản ghi bắt đầu (tiêu đề là dòng 1). Bằng chứng từ
    cột `evidence.<kind>` có `source = seller_csv`. Phiên bản định dạng CSV ngầm định là
    `levyrail.generic.v1` (CSV không có chỗ cho trường cấp lô); cột lạ bị từ chối.

## Vướng ở schema database (chưa đổi, cần founder quyết)

Brief cấm tạo migration, nên đã làm cách vòng dưới đây. Cả hai nên sửa bằng migration ở brief sau.

1. **`raw_events` unique trên (`rail`, `source_ref`, `payload_hash`) toàn hệ thống**, không theo org.
   Hai org gửi cùng payload `order-123` thì org thứ hai sẽ bị coi là trùng và mất dữ liệu; đồng thời
   lộ thông tin chéo org. Cách vòng: `ingest` ghi `source_ref = "<org_id>:<source_ref>"`.
   Đề xuất: thêm `org_id` vào khoá unique.
2. **`identifiers` unique trên (`kind`, `namespace`, `value`) toàn hệ thống.** Nếu cùng một ví là khách
   của hai org, org thứ hai không gắn được ví cho bên mua của mình (kết quả có cảnh báo
   `buyer.wallet: already registered elsewhere; not linked`), nên lần sau không tìm lại được bên mua
   theo ví, và việc insert bị từ chối cho biết ví đó đã có ở org khác. Đề xuất: khoá unique theo org
   (thêm `org_id` vào `identifiers` và đưa nó vào khoá unique).
3. **Không có cột `refund_of`** trên `transactions`: đang lưu trong `correlation_keys` (mục 7 ở trên).
   Đề xuất: cột `reverses_transaction_id` có khoá ngoại và kiểm cùng org.
