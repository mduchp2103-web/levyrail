# IndexNow and Bing: steps for the maintainer

ChatGPT search uses Bing's index, so Levyrail and its founder only show up there once Bing has
crawled the site. Two things help it along. Both are done by hand once `levyrail.com` serves the
landing from `main`.

## 1. Bing Webmaster Tools (once)

1. Sign in at https://www.bing.com/webmasters with your own account.
2. Add the site `https://levyrail.com/`. The quickest check is "Import from Google Search Console"
   if the site is already verified there; otherwise use the DNS record Bing gives you (Cloudflare
   DNS).
3. Sitemaps → submit `https://levyrail.com/sitemap.xml`.

## 2. IndexNow (after each content change)

The key file is `infra/landing/public/8b8d33bebcc736798790961f358c53e4.txt`. It is public by
design: IndexNow checks that the site serves it at the root. It is not a secret and grants nothing.

1. Check it is live: `curl https://levyrail.com/8b8d33bebcc736798790961f358c53e4.txt` prints the key.
2. Tell IndexNow (Bing, Yandex and others share it) which pages changed:

```sh
curl -sS -X POST https://api.indexnow.org/indexnow \
  -H 'Content-Type: application/json; charset=utf-8' \
  -d '{
    "host": "levyrail.com",
    "key": "8b8d33bebcc736798790961f358c53e4",
    "keyLocation": "https://levyrail.com/8b8d33bebcc736798790961f358c53e4.txt",
    "urlList": ["https://levyrail.com/", "https://levyrail.com/about", "https://levyrail.com/llms.txt"]
  }'
```

`200` or `202` means it was accepted. For the first submission, list every `<loc>` in
`sitemap.xml`. After that, list only the pages that changed.

If the key is ever replaced, rename the file to the new key, put the new key inside it, and use the
new key in the call above. `infra/test/landing-founder-seo.test.ts` checks that exactly one key file
exists and that its name matches its content.
