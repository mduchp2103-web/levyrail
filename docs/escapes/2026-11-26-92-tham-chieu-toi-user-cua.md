# Lỗi lọt vào `main`

Mục 5 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột               | Nội dung                                                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày              | 26/11/2026                                                                                                                                                                                                    |
| PR gốc            | #92 (0013, `check_refs_same_org`)                                                                                                                                                                             |
| Lỗi               | Tham chiếu tới **user của org khác** lọt qua trigger cùng-org khi org của dòng không có org cha (`api_keys.user_id`, `approvals.approver_user_id`); tìm ra khi viết test 0022 (LEV-004b-2)                    |
| Nguyên nhân       | Ngoại lệ agency `ref_org = parent_org_id` cho ra NULL khi không có org cha; `NOT (… AND NULL)` là NULL nên `IF` không raise. Test cũ chỉ thử agent khác org và user agency, không thử user của org ngang hàng |
| Test mới          | `packages/db/test/same-org-users.test.ts` (đỏ trước, xanh sau với migration 0021)                                                                                                                             |
| Mục checklist mới | Điều kiện trong trigger có vế có thể NULL: cả biểu thức phải bọc `IS NOT TRUE` / `IS TRUE`; test mỗi tham chiếu với một tenant ngang hàng không có org cha                                                    |
