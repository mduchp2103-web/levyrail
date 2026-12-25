/**
 * The action page's title in words: a verb, then what it acts on (C9, ops #4 8054380053).
 * Only types the API accepts are listed; an unknown type keeps its raw name as the title.
 * The raw type stays on the page, on its own line under the title.
 */
const WORDS: Readonly<Record<string, string>> = {
  "cms.publish_post": "Publish a WordPress post",
  "http.request": "HTTP request",
  "webhook.ping": "Webhook test",
  "stripe.refund": "Refund a Stripe payment",
  "shopify.refund_order": "Refund a Shopify order",
  "shopify.publish_product": "Publish a Shopify product",
  "shopify.publish_article": "Publish a Shopify article",
  "shopify.unpublish_product": "Unpublish a Shopify product",
  "shopify.unpublish_article": "Unpublish a Shopify article",
  "notion.create_page": "Create a Notion page",
  "notion.update_page": "Update a Notion page",
  "notion.archive_page": "Archive a Notion page",
  "slack.post_message": "Post a Slack message",
  "slack.delete_message": "Delete a Slack message",
  "discord.post_message": "Post a Discord message",
  "teams.post_message": "Post a Microsoft Teams message",
  "bluesky.publish_post": "Publish a Bluesky post",
  "webflow.publish_item": "Publish a Webflow item",
  "search_console.submit_sitemap": "Submit a sitemap to Search Console",
  "mailchimp.create_campaign": "Create a Mailchimp campaign",
  "woocommerce.refund_order": "Refund a WooCommerce order",
  "woocommerce.create_product": "Create a WooCommerce product",
};

/** The title for an action type: its words, or the raw type when it has none. */
export function actionTypeWords(type: string): string {
  return Object.hasOwn(WORDS, type) ? (WORDS[type] as string) : type;
}

/** Whether a type has words (the raw line under the title is shown only then). */
export function hasTypeWords(type: string): boolean {
  return Object.hasOwn(WORDS, type);
}
