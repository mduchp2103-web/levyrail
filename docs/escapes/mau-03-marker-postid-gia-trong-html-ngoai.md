# Mẫu lỗi đã bắt trong review

Mục 3 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột       | Nội dung                                                                                    |
| --------- | ------------------------------------------------------------------------------------------- |
| Mẫu       | Marker `postid-` giả trong HTML ngoài `<body>`                                              |
| Ở đâu     | LEV-003c (#110)                                                                             |
| Cách kiểm | Chỉ đọc class của phần tử `<body>` đã parse; comment, script, textarea, template không tính |
