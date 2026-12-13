import type { HttpClient } from "../http-client.js";
import type { Product, ApiResponse } from "../types/api.js";
import { BaseResource } from "./base-resource.js";

export class ProductsApi extends BaseResource<Product> {
  constructor(client: HttpClient) {
    super(client, "/products");
  }

  async deactivate(id: number): Promise<ApiResponse> {
    return this.writer.write({
      action: "deactivate", id,
      nextAction: `Re-read product ${id} and check whether it is already deactivated before retrying.`,
    });
  }

  async restore(id: number): Promise<ApiResponse> {
    return this.writer.write({
      action: "reactivate", id,
      nextAction: `Re-read product ${id} and check whether it is already active before retrying.`,
    });
  }

}
