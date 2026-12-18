import { createCustomerOpenFlowCheckers, inspectOpenFlowReadiness } from "../../modules/customer/customerOpenFlowCheckers.js";

// Startup reports composition only. The actual checks require a locked customer.
export class CustomerReferenceService {
  static service = Object.freeze({
    name: "customer.references",
    lifecycle: "singleton",
    dependencies: [],
    eager: true
  });

  inspectReadiness() {
    return inspectOpenFlowReadiness(createCustomerOpenFlowCheckers());
  }
}
