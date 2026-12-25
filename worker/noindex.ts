/**
 * #365: keep the admin portal out of search results. Static responses get
 * X-Robots-Tag from `public/_headers`; the worker's default export sets it on
 * every `/api/*` response with `withNoIndex`.
 *
 * Kept out of `worker/index.ts` on purpose: the Workers runtime treats every
 * named export of the entry module as an entrypoint, and refuses to start if
 * one is a plain value.
 */
export const ROBOTS_TAG = "noindex, nofollow";

/**
 * The response with `X-Robots-Tag` set. A copy is made because a response
 * passed through from `fetch()` has immutable headers; the body (including a
 * stream) is handed over untouched.
 */
export function withNoIndex(response: Response): Response {
  const copy = new Response(response.body, response);
  copy.headers.set("X-Robots-Tag", ROBOTS_TAG);
  return copy;
}
