# Mẫu lỗi đã bắt trong review

Mục 25 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột       | Nội dung                                                                                                                                                                                                                 |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Mẫu       | Test tạo role dùng chung của cả server (`levyrail_app`, `levyrail_auth`) bằng `if not exists … then create role` → hai gói test chạy song song cùng qua bước kiểm, gói sau lỗi `duplicate key … pg_authid_rolname_index` |
| Ở đâu     | LEV-005 #414/#419 (30/11, C7)                                                                                                                                                                                            |
| Cách kiểm | Tạo role dùng chung trong khối `begin create role …; exception when duplicate_object or unique_violation then null; end;` như migration 0002/0027; test chốt chặn `infra/test/group-role-creation.test.ts` quét repo     |
