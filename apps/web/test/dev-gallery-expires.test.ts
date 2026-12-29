// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createFakeClient } from "../src/dev/fake-client.js";
import { GALLERY_EXPIRES, galleryActions } from "../src/dev/gallery-set.js";
import { createPlannedApi } from "../src/planned.js";

/** The gallery set's shelf life is one value, named in the file's header (C7 nit 1 on #2215). */
describe("the gallery set ends at one named time", () => {
  it("every action's offer ends at GALLERY_EXPIRES", () => {
    const actions = galleryActions();
    expect(actions.length).toBeGreaterThan(0);
    for (const a of actions) expect(a.status.expires_at).toBe(GALLERY_EXPIRES);
  });

  it("the session ends at GALLERY_EXPIRES", async () => {
    const session = await createPlannedApi(createFakeClient(undefined, "gallery")).getSession();
    expect(session.expires_at).toBe(GALLERY_EXPIRES);
  });
});
