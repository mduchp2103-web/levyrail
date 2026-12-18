// The suite's one async wait (test/setup-async.ts): every findBy*/waitFor waits up to 5 s, so a
// render that lands after a 1 s stall of a busy runner is still found. Two workspaces (rule 16).
import { getConfig } from "@testing-library/dom";
import { cleanup, render, screen } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";

afterEach(cleanup);

function Late({ name, ms }: { name: string; ms: number }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => {
      setShown(true);
    }, ms);
    return () => {
      clearTimeout(t);
    };
  }, [ms]);
  return shown ? <p>{name} is ready</p> : null;
}

describe("the web suite's async wait", () => {
  it("is 5 s for every findBy*/waitFor", () => {
    expect(getConfig().asyncUtilTimeout).toBe(5_000);
  });

  for (const ws of ["Workspace A", "Workspace B"])
    it(`${ws}: a render 1.5 s late is still found without a timeout of its own`, async () => {
      render(<Late name={ws} ms={1_500} />);
      expect(await screen.findByText(`${ws} is ready`)).toBeTruthy();
    });
});
