import { afterEach, describe, expect, it } from "vitest";
import { focusLost, refocus } from "../src/focus.js";

afterEach(() => {
  document.body.innerHTML = "";
});

function add(html: string): HTMLElement {
  const box = document.createElement("div");
  box.innerHTML = html;
  document.body.append(box);
  return box.firstElementChild as HTMLElement;
}

describe("focusLost", () => {
  it("is true on <body>, on an element no longer on the page and on a disabled one", () => {
    (document.activeElement as HTMLElement | null)?.blur();
    expect(focusLost()).toBe(true);

    const gone = add("<button>Gone</button>");
    gone.focus();
    gone.remove();
    expect(focusLost()).toBe(true);

    const off = add("<button>Off</button>") as HTMLButtonElement;
    off.focus();
    off.disabled = true;
    expect(focusLost()).toBe(true);
  });

  it("is false on an enabled element on the page", () => {
    const field = add("<input aria-label='Name' />");
    field.focus();
    expect(focusLost()).toBe(false);
  });
});

describe("refocus", () => {
  it("leaves the focus where a person moved it", () => {
    const target = add("<h1 tabindex='-1'>Title</h1>");
    const field = add("<input aria-label='Name' />");
    field.focus();
    refocus(target);
    expect(document.activeElement).toBe(field);
  });

  it("moves a lost focus to the target, and ignores a missing target", () => {
    const target = add("<h1 tabindex='-1'>Title</h1>");
    refocus(null);
    refocus(undefined);
    expect(document.activeElement).toBe(document.body);
    refocus(target);
    expect(document.activeElement).toBe(target);
  });
});
