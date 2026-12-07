# Sửa một test đã merge (luật 9): nhà cung cấp trả 401 thì lần đọc kết thúc `no_credential`

| Cột         | Nội dung                                                                                                                                                                                                                   |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PR          | #813 (F1 #789: spec §5b route kết nối tài khoản và nit 1 của review #807, C1)                                                                                                                                              |
| Test        | `apps/worker/test/connector-read.pg.test.ts` dòng 306: sau khi nhà cung cấp trả 401, `expect(await code()).toBe("read_failed")` thành `toBe("no_credential")`. Không khẳng định nào khác đổi.                              |
| Vì sao      | C4 nêu ở review #807 (nit 1): 401/403 nghĩa là nhà cung cấp từ chối khoá (đã thu hồi hoặc đổi ở phía họ). Lý do một người xử lý được là "kết nối lại", tức `no_credential`; `read_failed` che mất điều đó. Hành vi đã đổi. |
| Ai cho phép | C4 (cổng core), PR #811 comment 7449701441: "allowed. Change exactly `apps/worker/test/connector-read.pg.test.ts:306` `read_failed` → `no_credential`, in its own commit with `docs/escapes/`, in the next PR".            |
| Cách kiểm   | Một commit riêng chỉ có file test này và tệp ghi chép này; C4 đối chiếu khi đọc delta. Ca 403 là khẳng định mới, ở commit kế.                                                                                              |
