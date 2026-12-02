import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { usePath } from "../src/router.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Shown() {
  return <p>{usePath()}</p>;
}

describe("router: the subscription of a mounted page", () => {
  it("listens to the back button while mounted and stops when the page goes away", () => {
    const added = vi.spyOn(window, "addEventListener");
    const removed = vi.spyOn(window, "removeEventListener");
    const { unmount } = render(<Shown />);
    const popstateAdds = added.mock.calls.filter(([type]) => type === "popstate");
    expect(popstateAdds).toHaveLength(1);
    expect(removed.mock.calls.filter(([type]) => type === "popstate")).toHaveLength(0);
    unmount();
    const popstateRemoves = removed.mock.calls.filter(([type]) => type === "popstate");
    expect(popstateRemoves).toHaveLength(1);
    // The very function that was added is the one removed: nothing keeps listening.
    expect(popstateRemoves[0]?.[1]).toBe(popstateAdds[0]?.[1]);
  });
});
