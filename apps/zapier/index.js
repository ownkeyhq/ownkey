import { authentication } from "./api.js";
import { creates, searches } from "./operations.js";
import manifest from "./package.json" with { type: "json" };
import { triggers } from "./triggers.js";

export default {
  version: manifest.version,
  platformVersion: "19.4.0",
  authentication,
  flags: { cleanInputData: false },
  triggers,
  searches,
  creates,
  searchOrCreates: {
    find_customer: {
      key: "find_customer",
      search: "find_customer",
      create: "create_customer",
      display: {
        label: "Find or Create Customer",
        description: "Finds a customer by email or creates one if the address is new.",
      },
    },
  },
};
