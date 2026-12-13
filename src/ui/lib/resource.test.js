import { describe, expect, it, vi } from "vitest";

import { readInto, resultOf } from "./resource.js";

describe("resultOf", () => {
  it("gives the answer's result, or the answer, and throws an error's words or its own", () => {
    expect(resultOf({ ok: true, result: { a: 1 } }, "No")).toEqual({ a: 1 });
    expect(resultOf("123", "No")).toBe("123");
    expect(() => resultOf({ error: { message: "Node says no" } }, "No")).toThrow("Node says no");
    expect(() => resultOf({ error: {} }, "No")).toThrow("No");
  });
});

describe("readInto", () => {
  const shown = ({ loaded, loading, error, value }) => ({ loaded, loading, error, value });
  // A read whose answer comes when the test says, and what was drawn for it.
  const reading = (st, opts = {}) => {
    const answer = Promise.withResolvers();
    const drawn = [];
    readInto(st, {
      ask: () => answer.promise,
      land: (value) => {
        st.value = value;
      },
      render: async () => drawn.push(shown(st)),
      ...opts,
    });
    const then = async (settle, value) => {
      answer[settle](value);
      await vi.waitFor(() => new Promise((ok) => setTimeout(ok)));
      return drawn;
    };
    return { answers: (value) => then("resolve", value), fails: (error) => then("reject", error) };
  };

  it("is loading till the answer comes, then draws it once", async () => {
    const st = { loaded: false, error: "Before" };
    const read = reading(st);
    expect(shown(st)).toEqual({ loaded: false, loading: true, error: null, value: undefined });
    expect(await read.answers(7)).toEqual([{ loaded: true, loading: false, error: null, value: 7 }]);
  });

  it("draws why it failed, also from what puts the answer in place", async () => {
    const failed = { loaded: false, loading: false, error: "Offline", value: undefined };
    expect(await reading({ loaded: true }).fails(new Error("Offline"))).toEqual([failed]);
    expect(await reading({}, { land: () => Promise.reject(new Error("Offline")) }).answers(7)).toEqual([failed]);
  });

  it("says once it's settled, landed or failed, before it's drawn", async () => {
    for (const how of ["answers", "fails"]) {
      const st = {};
      const order = [];
      await reading(st, { settled: () => order.push(["settled", st.loaded]), render: async () => order.push("drawn") })[how](new Error("Offline"));
      expect(order).toEqual([["settled", how === "answers"], "drawn"]);
    }
  });

  it("drops an older read's answer and its error for the newest one's", async () => {
    const st = {};
    const [first, second, third] = [reading(st), reading(st), reading(st)];
    expect(await first.answers(1)).toEqual([]);
    expect(await second.fails(new Error("Offline"))).toEqual([]);
    expect(shown(st)).toEqual({ loaded: undefined, loading: true, error: null, value: undefined });
    expect(await third.answers(3)).toEqual([{ loaded: true, loading: false, error: null, value: 3 }]);
  });

  it("drops an answer that doesn't count any more, also once it took a while to land", async () => {
    const st = {};
    let counts = false;
    expect(await reading(st, { counts: () => counts }).answers(1)).toEqual([]);
    counts = true;
    const land = async () => {
      counts = false;
    };
    expect(await reading(st, { counts: () => counts, land }).answers(1)).toEqual([]);
    expect(shown(st)).toEqual({ loaded: undefined, loading: true, error: null, value: undefined });
  });
});
