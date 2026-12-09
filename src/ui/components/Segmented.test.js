import { describe, expect, it } from "vitest";

import { installFakeDom } from "../testing/fakeDom.js";
import { segmented } from "./Segmented.js";

// Joost's, Sofía's, Sam's and Priya's, round 14: Appearance's three choices had a thumb half the track wide,
// over "Light", as the track's width assumed two.
describe("segmented", () => {
  const draw = (ids, selected) =>
    segmented({ label: "Choice", items: ids.map((id) => ({ id, text: id })), selected, onSelect: () => {} });

  it("sizes its thumb by its own number of choices, and puts it on the one picked", () => {
    installFakeDom();
    for (const [ids, selected, index] of [
      [["a", "b"], "b", 1],
      [["system", "light", "dark"], "light", 1],
      [["system", "light", "dark"], "dark", 2],
      [["w", "x", "y", "z"], "w", 0],
    ]) {
      const style = draw(ids, selected).getAttribute("style");
      expect(style).toContain(`--seg-count: ${ids.length};`);
      expect(style).toContain(`--seg-index: ${index};`);
    }
  });
});
