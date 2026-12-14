/**
 * What a wallet's answer holds. One that's an error throws, in its words, or
 * `failed` where it has none.
 * @param {any} resp
 * @param {string} failed
 */
export function resultOf(resp, failed) {
  if (resp?.error) throw new Error(resp.error.message ?? failed);
  return resp?.result ?? resp;
}

/**
 * Read something into the state the screens draw it from: `loading` till it's
 * answered, then `loaded`, or `error` with why not, and drawn again. Only the
 * newest read lands, and only while it `counts`: an older one's answer, or its
 * error, changes nothing.
 *
 * @param {{ loaded: boolean, loading: boolean, error: string | null, read?: object | null }} st
 * @param {object} opts
 * @param {() => Promise<any> | undefined} opts.ask
 * @param {(answer: any) => void | Promise<void>} opts.land - puts the answer in `st`; what it throws is the error
 * @param {() => boolean} [opts.counts]
 * @param {() => void} [opts.settled] - once it landed or failed, before it's drawn
 * @param {() => Promise<any> | undefined} [opts.render]
 * @returns {object} this read: `st.read` for as long as it's the newest
 */
export function readInto(st, { ask, land, counts = () => true, settled, render }) {
  const read = {};
  Object.assign(st, { loading: true, error: null, read });
  const current = () => st.read === read && counts();
  (async () => {
    try {
      const answer = await ask();
      if (!current()) return;
      const landing = land(answer);
      if (landing) {
        await landing;
        if (!current()) return;
      }
      Object.assign(st, { loaded: true, loading: false });
    } catch (e) {
      if (!current()) return;
      Object.assign(st, { loaded: false, loading: false, error: e?.message ?? String(e) });
    }
    settled?.();
    render?.()?.catch?.(() => {});
  })();
  return read;
}
