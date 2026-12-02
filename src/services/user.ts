import { Lifetime } from "awilix";
import { UserService as MedusaUserService } from "@medusajs/medusa";
import { User } from "../models/user";
import { CreateUserInput as MedusaCreateUserInput } from "@medusajs/medusa/dist/types/user";
import StoreRepository from "../repositories/store";
import WalletRepository from "../repositories/wallet";

const RAYVVIN_DEFAULT_SALES_CHANNEL_ID = "sc_01JKTTMNQDSX3CY2T57GCZTCQM";

type CreateUserInput = {
  store_id?: string;
} & MedusaCreateUserInput;

class UserService extends MedusaUserService {
  static LIFE_TIME = Lifetime.SCOPED;
  protected readonly loggedInUser_: User | null;
  protected readonly storeRepository_: typeof StoreRepository;
  protected readonly walletRepository_: typeof WalletRepository;

  constructor(container, options) {
    // @ts-expect-error prefer-rest-params
    super(...arguments);
    this.storeRepository_ = container.storeRepository;
    this.walletRepository_ = container.walletRepository;

    try {
      this.loggedInUser_ = container.loggedInUser;
    } catch (e) {
      // Avoid errors when backend first runs
    }
  }

  async create(user: CreateUserInput, password: string): Promise<User> {
    if (!user.store_id) {
      const storeRepo = this.manager_.withRepository(this.storeRepository_);
      const storeName =
        ((user.metadata as any)?.businessName ||
          (user.metadata as any)?.store_name ||
          (user.first_name ? `${user.first_name}'s Shop` : "Rayvvin UK Shop")) as string;
      let newStore = storeRepo.create({
        name: storeName,
        default_currency_code: "gbp",
        default_sales_channel_id: RAYVVIN_DEFAULT_SALES_CHANNEL_ID,
        metadata: {
          country_code: "gb",
          ...(user.metadata || {}),
        },
      });
      newStore = await storeRepo.save(newStore);
      user.store_id = newStore.id;
    }

    const newUser = await super.create(user, password);
    return newUser;
  }
}

export default UserService;
