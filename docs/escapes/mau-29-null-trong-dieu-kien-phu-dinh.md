# Mẫu lỗi đã bắt trong review

Pattern 29 (23/12/2026, C4; an escape in 0002, see `2026-12-23-0002-app-org-visible-null.md`). Related: pattern 10 (`mau-10-dieu-kien-trigger-co-null-if.md`), the same NULL in a trigger condition.

| Cột       | Nội dung                                                                                                                                                                                                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mẫu       | A guard in SQL or PL/pgSQL refuses with `IF NOT f(…) THEN raise` or `IF a OR NOT f(…) THEN raise`, where `f` can return NULL (a missing setting, a NULL column, a comparison with NULL). NULL is not true, so the guard lets the call through: default deny turns into default allow. |
| Ở đâu     | `app_org_visible` with no session org, in the definer functions of 0010, 0011, 0012, 0033, 0124 and 0137 (23/12/2026).                                                                                                                                                                |
| Cách kiểm | In every new or changed guard, write `IF f(…) IS NOT TRUE THEN raise` (or make `f` return `coalesce(…, false)`), never `NOT f(…)` on a value that can be NULL. Each definer function that checks the tenant has a test called with no session org, which must be refused.             |
