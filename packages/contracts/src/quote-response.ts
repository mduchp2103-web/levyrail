import { z } from "zod";
import { QuoteStatus } from "./quote.js";

/**
 * Body of `POST /v1/quotes`. A calculated quote comes as a signed JWS. Anything else comes
 * with its exact status and reasons and no quote: there is no payable amount to sign, and the
 * seller's middleware follows its FallbackPolicy.
 */
export const QuoteResponse = z
  .object({
    status: QuoteStatus,
    /** JWS compact of the quote; null unless `status` is `calculated`. */
    quote: z
      .string()
      .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
      .nullable(),
    review_reasons: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/)),
  })
  .strict()
  .superRefine((r, ctx) => {
    if ((r.status === "calculated") !== (r.quote !== null)) {
      ctx.addIssue({
        code: "custom",
        path: ["quote"],
        message: "is present exactly when status is calculated",
      });
    }
  });
export type QuoteResponse = z.infer<typeof QuoteResponse>;
