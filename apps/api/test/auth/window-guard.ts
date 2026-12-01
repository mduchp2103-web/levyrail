// Rate-limit windows are fixed minutes of the database clock (migration 0029). A test that counts
// several hits and straddles the end of a minute has them counted in two windows, so the counter
// restarts at 0 and the expected 429 does not come (the flakes of 30/11 and 1/12, founder #278).
// `awaitSafeWindow` makes such a test start at least `guardSeconds` before a minute ends. PGlite
// uses the system clock, so the JS clock is the database clock here. No assertion is touched.
export async function awaitSafeWindow(guardSeconds = 10): Promise<void> {
  const second = (Date.now() % 60_000) / 1000;
  if (second < 60 - guardSeconds) return;
  await new Promise((resolve) => setTimeout(resolve, (61 - second) * 1000));
}
