// L3-F1 (C12, ops #5 8127556968): a read whose answer lands after the render that drew "loading"
// and before the effect that subscribes was never drawn: `emit` found no listener and nothing
// looked again, so the part kept its skeleton for ever. Rendered outside act(), React runs the
// passive effects in a later task, while an answer that is already settled lands in a microtask
// right after the commit: exactly that gap. Two reads in one render, as on the Overview.
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { useRead } from "../src/read-cache.js";

type ActFlag = { IS_REACT_ACT_ENVIRONMENT?: boolean | undefined };
let before: boolean | undefined;
beforeEach(() => {
  before = (globalThis as ActFlag).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as ActFlag).IS_REACT_ACT_ENVIRONMENT = false;
});
afterEach(() => {
  (globalThis as ActFlag).IS_REACT_ACT_ENVIRONMENT = before;
  document.body.innerHTML = "";
});

function Part({ name, value }: { name: string; value: string }) {
  const r = useRead(`race:${name}`, () => Promise.resolve(value), { hold: false });
  return <p data-part={name}>{r.kind === "ready" ? r.value : "loading"}</p>;
}

const settle = () =>
  new Promise<void>((resolve) => {
    window.setTimeout(resolve, 50);
  });

it.each([
  ["org-a", "a1", "a2"],
  ["org-b", "b1", "b2"],
])("draws answers that land before the subscription (%s)", async (_org, one, two) => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  root.render(
    <>
      <Part name={`${one}-waiting`} value={one} />
      <Part name={`${two}-recent`} value={two} />
    </>,
  );
  await settle();
  await settle();
  expect([...host.querySelectorAll("p")].map((p) => p.textContent)).toEqual([one, two]);
  root.unmount();
});
