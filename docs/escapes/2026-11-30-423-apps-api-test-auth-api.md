# Sửa test đã có, được phép (luật 9)

Mục 7 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| Ngày               | 30/11/2026                                                                                                                           |
| PR, commit         | #423, `7e6da3a`                                                                                                                      |
| Cho phép           | #278 10:00 điểm 2 (C2)                                                                                                               |
| Test               | `apps/api/test/auth/api-keys.test.ts` › key thứ ba bị từ chối (dòng 165)                                                             |
| Thay đổi           | `JSON.stringify(list).not.toContain("w3")` → `list.data.map(k => k.agent_name).not.toContain("w3")` (id ngẫu nhiên có thể chứa "w3") |
| Đối chiếu của cổng | C4: 1 file, +1/−1; ý assertion giữ nguyên, kiểm `action_agents` bên dưới còn nguyên ✅                                               |
