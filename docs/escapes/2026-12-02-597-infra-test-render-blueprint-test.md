# Sửa test đã có, được phép (luật 9)

Mục 23 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                                                                                              |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 2/12/2026                                                                                                                                                                                                             |
| PR, commit         | #597, `248464f`                                                                                                                                                                                                       |
| Cho phép           | C6 ở #597                                                                                                                                                                                                             |
| Test               | `infra/test/render-blueprint.test.ts` › "LEVYRAIL_FREE_DAILY_ACTIONS is declared but not enforced yet (no code reads it)…"                                                                                            |
| Thay đổi           | Bỏ `NOT_READ`: `LEVYRAIL_FREE_DAILY_ACTIONS` nay được API đọc (#515) → khẳng định được đọc và giá trị trong `render.yaml` là 1–6 chữ số; đúng việc comment của ca dặn ("move it out of NOT_READ and check the value") |
| Đối chiếu của cổng | C6: khẳng định `LEVYRAIL_FREE_MAX_KEYS` giữ nguyên; chỉ đảo một khẳng định đã hết hạn theo thiết kế và thêm kiểm giá trị; 33/33 xanh ✅                                                                               |
