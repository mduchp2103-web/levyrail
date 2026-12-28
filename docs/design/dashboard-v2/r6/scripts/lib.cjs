// Shared helpers: the Turnstile stand-in (a third party; the API runs LEVYRAIL_HUMAN_CHECK=fake).
const STUB = `window.turnstile={render:(el,o)=>{setTimeout(()=>o.callback("fake-human-token"),50);return "w1"},remove(){},reset(){},execute(){}};`;
exports.stubTurnstile = async (ctx) => {
  await ctx.route("https://challenges.cloudflare.com/**", (r) =>
    r.fulfill({ status: 200, contentType: "text/javascript", body: STUB }),
  );
};
exports.BASE = "http://127.0.0.1:5199";
