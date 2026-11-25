# Tiến độ LEV-003 – Codex WordPress adapter – 24/11/2026

## Adapter

- Nhánh `codex/lev-003-cms-wordpress` · head `f075e612e3d81e078e0562c1dcceb1829f70c4ce` · draft [#77](https://github.com/mduchp2103-web/levyrail/pull/77), base `claude/lev-002a-data`.
- Adapter gắn với một site, xác thực bằng Application Password, đọc dữ liệu thô bằng `context=edit`, gửi một POST khi publish và phân loại kết quả. Adapter trả `unknown` khi timeout, gặp 5xx hoặc không đọc được dữ liệu để worker đối soát chỉ đọc.
- #63 đã merge. Bộ test dùng hai site của WordPress fake, bộ đếm lần ghi của fake và nhật ký request của proxy HTTPS. Proxy ghi từng request để kiểm tra cả trường hợp timeout sau khi đã ghi.

## Kiểm tra

- `pnpm lint`, `pnpm typecheck` và `pnpm test` đều đạt trên nhánh adapter (1.116 test với PostgreSQL 17). Đã chạy lại lint, typecheck và sáu test tích hợp của adapter trên head cuối.

## Việc còn lại

- Port nhắc đến `normalizeText` và `cmsContentHash`, nhưng contracts chưa export hai hàm này. Adapter giữ nguyên nội dung thô. Test so sánh hash NFC/LF cần chờ hàm dùng chung. [Finding trên #58](https://github.com/mduchp2103-web/levyrail/pull/58#issuecomment-7144496357)
- Claude bổ sung export dùng chung và merge #58. Sau đó Codex thêm kiểm tra hash, đổi base của draft sang `main` và chạy lại các kiểm tra trên head mới.

## Founder questions

None.
