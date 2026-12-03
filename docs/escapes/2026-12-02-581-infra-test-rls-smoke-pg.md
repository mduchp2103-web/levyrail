# Sửa test đã có, được phép (luật 9)

Mục 21 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ngày               | 2/12/2026                                                                                                                                                                                  |
| PR, commit         | #581, `aac4af0`                                                                                                                                                                            |
| Cho phép           | #278 2/12 08:34 mục 1 (C7)                                                                                                                                                                 |
| Test               | `infra/test/rls-smoke.pg.test.ts` › "…except the two INSERTs of issue #316", "once #316 is fixed…", "a GRANT OPTION on the known INSERT…"                                                  |
| Thay đổi           | (1) không còn dòng `KNOWN`; `INSERT` trên `fx_rates`/`rule_packs` nay là finding (`breaks` cho từng bảng); (2) xoá ca "once #316 is fixed"; (3) ca GRANT OPTION bỏ bước cấp lại ở hoàn tác |
| Đối chiếu của cổng | C4: 1 file, +15/−26, diff cả PR trùng commit; regex và các phép phá khác giữ, ca (1) chặt hơn ✅                                                                                           |
