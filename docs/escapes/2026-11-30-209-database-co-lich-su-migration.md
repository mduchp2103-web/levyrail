# Lỗi lọt vào `main`

Mục 9 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột               | Nội dung                                                                                                                                                                                                                                                             |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày              | 30/11/2026                                                                                                                                                                                                                                                           |
| PR gốc            | #209, #210 (job migration); lộ ra khi C4 review #279                                                                                                                                                                                                                 |
| Lỗi               | Database có lịch sử migration rẽ nhánh (một migration của nhánh khác mang thời điểm muộn hơn) thì drizzle **lặng lẽ bỏ qua** migration cũ hơn của bản build; job vẫn báo thành công, và với #279 `/ready` còn báo `200 ahead` trên một schema thiếu bảng. Issue #285 |
| Nguyên nhân       | Migrator của drizzle chỉ chạy file có `folderMillis` lớn hơn dòng mới nhất; job chỉ đọc hash mới nhất, không kiểm mọi file của bản build đã được ghi                                                                                                                 |
| Test mới          | Chưa có (chờ sửa ở #285); C4 thêm ca vào `tests/critical` khi PR sửa merge. Ca chứng minh trên #279 ghi trong review                                                                                                                                                 |
| Mục checklist mới | §8: sau khi migrate, mọi migration của bản build có trong `drizzle.__drizzle_migrations`; lịch sử rẽ nhánh làm job dừng                                                                                                                                              |
