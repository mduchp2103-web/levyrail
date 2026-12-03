# Sửa test đã có, được phép (luật 9)

Mục 31 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ngày               | 2/12/2026                                                                                                                                                                                                                      |
| PR, commit         | #685, `79fe3040`                                                                                                                                                                                                               |
| Cho phép           | Founder gõ trực tiếp trong tab C1, 2/12 (luật 9; đề xuất #278 7361104072) (C1)                                                                                                                                                 |
| Test               | `apps/worker/test/loop-db-errors.test.ts` › "a job that throws is not run again…"; `apps/worker/test/loop-db-errors.pg.test.ts` › ca PostgreSQL thật                                                                           |
| Thay đổi           | Đúng 3 khẳng định ghim dạng dòng log: `worker job failed: …` → `worker job failed (dispatch): …` (regex thứ hai nhận `dispatch, reconcile hoặc verify`); nit 2 của C4 ở #678 (thêm `job.kind`). Prettier xuống dòng regex đầu. |
| Đối chiếu của cổng | C4 đối chiếu từng dòng: đạt (`79fe304` ở review #685, comment 7363383134)                                                                                                                                                      |
