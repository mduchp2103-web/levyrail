// Fake facilitator and client for the official x402 middlewares (x402 protocol v2,
// @x402/* 2.31.0). No network: verify/settle answers are scripted per test.
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { type FacilitatorClient, type RoutesConfig, x402ResourceServer } from "@x402/core/server";
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  SupportedResponse,
  VerifyResponse,
} from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/server";

export const NETWORK = "eip155:8453";
export const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const PAY_TO = "0x209693Bc6afc0C5328bA36FaF03C514EF312287C";
export const PAYER = "0x857b06519E91e3A54538791bDbb0E22373e36b66";
export const TX = "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef";
export const NONCE = "0xf3746613c2d920b5fdabc0856f2aeb2d4f88ee6037b8cc5d04a71a4462f13480";

export class FakeFacilitator implements FacilitatorClient {
  settleOk = true;
  verifyOk = true;
  settles = 0;
  verify(): Promise<VerifyResponse> {
    return Promise.resolve(
      this.verifyOk
        ? { isValid: true, payer: PAYER }
        : { isValid: false, invalidReason: "invalid_exact_evm_payload_signature", payer: PAYER },
    );
  }
  settle(_p: PaymentPayload, r: PaymentRequirements): Promise<SettleResponse> {
    this.settles++;
    return Promise.resolve(
      this.settleOk
        ? { success: true, transaction: TX, network: r.network, payer: PAYER }
        : {
            success: false,
            errorReason: "insufficient_funds",
            transaction: "",
            network: r.network,
            payer: PAYER,
          },
    );
  }
  getSupported(): Promise<SupportedResponse> {
    return Promise.resolve({
      kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK }],
      extensions: [],
      signers: {},
    });
  }
}

export function makeServer(facilitator: FacilitatorClient): x402ResourceServer {
  return new x402ResourceServer(facilitator).register(NETWORK, new ExactEvmScheme());
}

export const ROUTES: RoutesConfig = {
  "GET /paid": {
    accepts: {
      scheme: "exact",
      payTo: PAY_TO,
      price: { asset: USDC_BASE, amount: "10000", extra: { name: "USD Coin", version: "2" } },
      network: NETWORK,
    },
    description: "A paid resource",
  },
};

/** Builds a PAYMENT-SIGNATURE header from a 402 response's PAYMENT-REQUIRED header. */
export function paymentHeader(paymentRequired: string): string {
  const required = decodePaymentRequiredHeader(paymentRequired);
  const accepted = required.accepts[0];
  if (accepted === undefined) throw new Error("no accepts");
  return encodePaymentSignatureHeader({
    x402Version: 2,
    resource: required.resource,
    accepted,
    payload: {
      signature: `0x${"ab".repeat(65)}`,
      authorization: {
        from: PAYER,
        to: PAY_TO,
        value: accepted.amount,
        validAfter: "0",
        validBefore: "9999999999",
        nonce: NONCE,
      },
    },
  });
}
