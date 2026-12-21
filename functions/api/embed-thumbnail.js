/* GET /api/embed-thumbnail?url=… – admin helper.

   Returns the provider's official poster for a YouTube / Vimeo / Dailymotion
   embed — and the real length in seconds when the provider publishes one
   (Vimeo and Dailymotion do; YouTube does not without an API key, so its
   `duration` is 0 and the admin is asked to type it). An unknown host gets an
   empty `url`: the row is then marked as needing a picture (the admin asks for
   an upload and the public site shows the placeholder). It never returns a
   placeholder logo, because that would look like a saved thumbnail.

   This runs only when an admin saves an embed. The result is written onto the
   row, so the public site never re-asks — no D1 or KV read per page view. */

import { isAdminRequest } from "../_lib/auth.js";
import { embedMeta } from "../_lib/catalogue.js";
import { fail } from "../_lib/http.js";

export async function onRequestGet({ request, env }) {
  if (!(await isAdminRequest({ request, env }))) return fail("Unauthorized", 401);
  const url = new URL(request.url).searchParams.get("url") || "";
  let meta = { thumbnail: "", durationSeconds: 0 };
  if (url) {
    try {
      meta = await embedMeta(url);
    } catch (error) {
      meta = { thumbnail: "", durationSeconds: 0 };
    }
  }
  return Response.json(
    {
      url: meta.thumbnail,
      /* Seconds, 0 when the provider does not publish a length. */
      duration: meta.durationSeconds
    },
    { headers: { "cache-control": "no-store" } }
  );
}
