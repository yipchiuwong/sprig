import type { AddressInfo } from "node:net";
import type { Keypair } from "@stellar/stellar-sdk";
import { x402Facilitator } from "@x402/core/facilitator";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme as FacilitatorScheme } from "@x402/stellar/exact/facilitator";
import { ExactStellarScheme as ServerScheme } from "@x402/stellar/exact/server";
import express from "express";
import { NETWORK, RPC_URL, XLM, toUnits } from "./network.ts";

export interface Product {
  /** Price in XLM. */
  price: string;
  body: object;
}

/**
 * Starts an ordinary x402 shop. It uses only stock x402 packages and knows
 * nothing about Sprig, which is the point: any x402 seller can be paid.
 *
 * `facilitator` settles payments and covers their network fees.
 */
export async function startSeller(options: {
  payTo: string;
  facilitator: Keypair;
  products: Record<string, Product>;
  port?: number;
}): Promise<{ url: string; close: () => void }> {
  const { payTo, products, port = 0 } = options;
  const facilitator = new x402Facilitator().register(
    NETWORK,
    new FacilitatorScheme([createEd25519Signer(options.facilitator.secret(), NETWORK)], {
      rpcConfig: { url: RPC_URL },
    }),
  );
  const resourceServer = new x402ResourceServer({
    verify: (payload, requirements) => facilitator.verify(payload, requirements),
    settle: (payload, requirements) => facilitator.settle(payload, requirements),
    getSupported: async () => facilitator.getSupported() as never,
  }).register(NETWORK, new ServerScheme());

  const routes = Object.fromEntries(
    Object.entries(products).map(([path, { price }]) => [
      `GET ${path}`,
      {
        accepts: {
          scheme: "exact",
          network: NETWORK,
          payTo,
          price: { asset: XLM, amount: toUnits(price).toString() },
        } as const,
      },
    ]),
  );

  const app = express();
  app.use(paymentMiddleware(routes, resourceServer));
  for (const [path, { body }] of Object.entries(products)) {
    app.get(path, (_request, response) => {
      response.json(body);
    });
  }
  const listener = app.listen(port, "127.0.0.1");
  await new Promise((resolve, reject) => listener.once("listening", resolve).once("error", reject));
  const address = listener.address() as AddressInfo;
  return { url: `http://127.0.0.1:${address.port}`, close: () => listener.close() };
}
