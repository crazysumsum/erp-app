import { CustomerReferenceProviderRegistry } from "./CustomerReferenceProviderRegistry.js";
import { FulfillmentCustomerReferenceProvider } from "../fulfillment/FulfillmentCustomerReferenceProvider.js";
import { SalesCustomerReferenceProvider } from "../sales/SalesCustomerReferenceProvider.js";

const requiredProviders = [
  { id: "sales", contract: "sales-customer-references/v1" },
  { id: "fulfillment", contract: "fulfillment-customer-references/v1" },
  { id: "returns", contract: "returns-customer-references/v1" },
  { id: "receivables", contract: "ar-customer-references/v1" },
  { id: "payment-refund", contract: "payment-refund-customer-references/v1" }
];

// Legacy v1 diagnostics only. Never used for lifecycle commands or startup.
export async function createCustomerReferenceService({ services, options = {} }) {
  const database = await services.resolve("mysqldatabase");
  return new CustomerReferenceProviderRegistry({
    timeoutMs: options.timeoutMs,
    requiredProviders,
    providers: [new FulfillmentCustomerReferenceProvider({ database }), new SalesCustomerReferenceProvider({ database })]
  });
}
