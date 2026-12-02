import type { Context } from "hono";
import type { AppEnv } from "./types";
import { renderErrorPage } from "./renderErrorPage";

// givefood/templates/403.html -- Django never registers this via a
// handler403/urls.py entry (there is none); it falls back to its own
// default view (django.views.defaults.permission_denied), which resolves
// "403.html" purely by filename convention once DEBUG=False, rendered
// with the request still attached so context_processors.py's context()
// runs same as any other page. That view only ever runs off Django's
// PermissionDenied exception path, which nothing in this app's ported
// surface raises -- every existing 403 in this codebase (human.ts,
// updates.ts's unsubscribe, mobsub.ts, webpush.ts) is a deliberate bare
// `new Response("", { status: 403 })`, matching the SAME Django views'
// own HttpResponseForbidden() calls, which never render 403.html either.
//
// ONE CALLER: middleware/adminAuth.ts's refuseAdmin, the answer to any
// request under /admin that does not carry a Cloudflare Access token for the
// admin. Django had no equivalent (its admin redirected to a sign-in page);
// with Access doing the sign-in, a request that reaches the Worker without a
// valid token went round Access, and a plain refusal page is the right
// answer. The existing bare-403 endpoints above are still left alone: wiring
// this into them would be a behaviour change from Django parity, not a fix.
export async function render403(c: Context<AppEnv>): Promise<string> {
  return renderErrorPage(c, "403.njk");
}
