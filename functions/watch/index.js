/* GET /watch/ — the static watch page.
   ----------------------------------------------------------------------------
   A watch page always has a video in its address, so it is handled by
   ../watch/[id].js (which also owns the 301s from the old /watch/?v=61 links).
   This Function only answers the bare /watch/ address: the page as it is,
   which shows "not available" because there is no video in the URL.
   ========================================================================== */

export async function onRequestGet(context) {
  try {
    const next = await context.next();
    if (next && next.ok) return next;
  } catch (error) {
    /* Fall through to the asset binding. */
  }
  try {
    if (context.env && context.env.ASSETS) {
      return await context.env.ASSETS.fetch(
        new Request(new URL("/watch/index.html", context.request.url))
      );
    }
  } catch (error) {
    /* Nothing else to serve. */
  }
  return new Response("Not found", { status: 404 });
}
