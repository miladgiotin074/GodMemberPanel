import { createMtClient as createShared, type MtAccount } from "@gmp/shared/mtproto";
import { getSettings } from "./settings";

export {
  Api,
  TelegramClient,
  closeMtClient,
  connectAccount,
  getFreezeInfo,
  mtCall,
  phoneOf,
  type MtAccount,
} from "@gmp/shared/mtproto";

export async function createMtClient(account: MtAccount) {
  return createShared(account, await getSettings());
}
