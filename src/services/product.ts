import { Lifetime } from "awilix";
import {
  ProductService as MedusaProductService,
  Product,
  User,
} from "@medusajs/medusa";
import {
  CreateProductInput as MedusaCreateProductInput,
  FindProductConfig,
  ProductSelector as MedusaProductSelector,
} from "@medusajs/medusa/dist/types/product";

type ProductSelector = {
  store_id?: string;
} & MedusaProductSelector;

type CreateProductInput = {
  store_id?: string;
} & MedusaCreateProductInput;

class ProductService extends MedusaProductService {
  static LIFE_TIME = Lifetime.SCOPED;
  protected readonly loggedInUser_: User | null;

  constructor(container, options) {
    // @ts-expect-error prefer-rest-params
    super(...arguments);

    try {
      this.loggedInUser_ = container.loggedInUser;
    } catch (e) {
      // avoid errors when backend first runs
    }
  }

  private isPlatformAdmin(): boolean {
    if (!this.loggedInUser_) return false;
    return (
      String(this.loggedInUser_.role || "").toLowerCase() === "admin" ||
      Boolean((this.loggedInUser_.metadata as any)?.is_super_admin)
    );
  }

  async list(
    selector: ProductSelector,
    config: FindProductConfig = {}
  ): Promise<Product[]> {
    if (
      !selector.store_id &&
      this.loggedInUser_?.store_id &&
      !this.isPlatformAdmin()
    ) {
      selector.store_id = this.loggedInUser_.store_id;
    }

    const nextConfig: FindProductConfig = { ...config };
    if (nextConfig.select && !nextConfig.select.includes("store_id" as any)) {
      nextConfig.select = [...nextConfig.select, "store_id" as any];
    }
    nextConfig.relations = Array.from(
      new Set([...(nextConfig.relations || []), "store"])
    );

    return await super.list(selector, nextConfig);
  }

  async listAndCount(
    selector: ProductSelector,
    config: FindProductConfig = {}
  ): Promise<[Product[], number]> {
    if (
      !selector.store_id &&
      this.loggedInUser_?.store_id &&
      !this.isPlatformAdmin()
    ) {
      selector.store_id = this.loggedInUser_.store_id;
    }
    const nextConfig: FindProductConfig = {
      ...config,
      relations: Array.from(new Set([...(config?.relations || []), "store"])),
    };

    return await super.listAndCount(selector, nextConfig);
  }

  async retrieve(
    productId: string,
    config: FindProductConfig = {}
  ): Promise<Product> {
    const nextConfig: FindProductConfig = {
      ...config,
      relations: Array.from(new Set([...(config?.relations || []), "store"])),
    };

    const product = await super.retrieve(productId, nextConfig);

    if (
      !this.isPlatformAdmin() &&
      product.store?.id &&
      this.loggedInUser_?.store_id &&
      product.store.id !== this.loggedInUser_.store_id
    ) {
      throw new Error("Product does not exist in store.");
    }

    return product;
  }

  async create(productObject: CreateProductInput): Promise<Product> {
    if (!productObject.store_id && this.loggedInUser_?.store_id) {
      productObject.store_id = this.loggedInUser_.store_id;
    }

    return await super.create(productObject);
  }
}

export default ProductService;
