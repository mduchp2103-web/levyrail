# Lỗi lọt vào `main`

Mục 10 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột               | Nội dung                                                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày              | 30/11/2026                                                                                                                                              |
| PR gốc            | spec `docs/lev-013/spec.md` §4 (#257); lộ ra khi C4 review #268                                                                                         |
| Lỗi               | `http.request` nhận `url` có query chứa secret (`?api_key=…`); giá trị đó vào hash, màn hình duyệt, receipt và log chỉ-thêm, không xoá được. Issue #298 |
| Nguyên nhân       | Spec đóng hình dạng payload (không header, không token) nhưng không nói gì về query; câu "a secret has no place to go" không đúng                       |
| Test mới          | Chưa có (chờ quyết ở #298); ca chứng minh ghi trong review #268                                                                                         |
| Mục checklist mới | §7: một trường tự do (URL, query, ghi chú) có thể chứa secret không? Nếu có, từ chối hoặc không lưu vào bảng chỉ-thêm                                   |
