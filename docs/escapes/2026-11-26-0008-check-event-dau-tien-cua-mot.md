# Lỗi lọt vào `main`

Mục 6 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột               | Nội dung                                                                                                                                                                                  |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày              | 26/11/2026                                                                                                                                                                                |
| PR gốc            | 0008 (`check_quote_event`, báo giá thuế)                                                                                                                                                  |
| Lỗi               | Event đầu tiên của một quote nhận **mọi** trạng thái (bound, consumed…), không chỉ `created`; và `check_quote_binding` cho bind một quote chưa từng `issued` (không có event); issue #160 |
| Nguyên nhân       | `prev` là NULL ở event đầu nên mỗi vế `(prev = … AND …)` là NULL; `IF NOT (… OR NULL)` không raise. Cùng kiểu lỗi với `check_refs_same_org`                                               |
| Test mới          | `packages/db/test/quotes.test.ts` "the first event (issue #160)" và "binding a quote that never reached issued" (đỏ trước, xanh sau với migration 0023)                                   |
| Mục checklist mới | Mục checklist NULL-safe đã thêm ở #161                                                                                                                                                    |
