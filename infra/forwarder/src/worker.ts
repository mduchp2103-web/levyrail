// The Cloudflare Worker around `forward()` (ADR-005 §13 item 7). Its routes and settings are in
// ../wrangler.jsonc; the two variables are secrets of the Worker and are never in this repository.
import { type ForwarderEnv, forward } from "./forwarder.js";

export default {
  // `no-store`: the platform's cache never answers for the API and never keeps one of its answers.
  fetch: (request: Request, env: ForwarderEnv): Promise<Response> =>
    forward(request, env, (outgoing) => fetch(outgoing, { cache: "no-store" })),
};
