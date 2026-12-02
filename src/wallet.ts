import {
  BaseError,
  RpcRequestError,
  createPublicClient,
  createWalletClient,
  erc20Abi,
  http,
  keccak256,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import type { ChainReader } from "./checks/simulation.js";

/**
 * The wallet the agent never touches directly. The key lives only in this process.
 * Version 0 runs on Base Sepolia (testnet) only.
 */
export class Wallet implements ChainReader {
  readonly chain = baseSepolia;
  readonly address: Address;
  private readonly publicClient;
  private readonly walletClient;

  constructor(privateKey: Hex, rpcUrl?: string) {
    const account = privateKeyToAccount(privateKey);
    const transport = http(rpcUrl || undefined);
    this.address = account.address;
    this.publicClient = createPublicClient({ chain: baseSepolia, transport });
    this.walletClient = createWalletClient({ account, chain: baseSepolia, transport });
  }

  explorer(hash: Hash): string {
    return `${this.chain.blockExplorers.default.url}/tx/${hash}`;
  }

  async getCode(address: Address): Promise<Hex | undefined> {
    return this.publicClient.getCode({ address });
  }

  async simulate(tx: { to: Address; data?: Hex; value: bigint }): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      await this.publicClient.call({ account: this.address, to: tx.to, data: tx.data, value: tx.value });
      return { ok: true };
    } catch (error) {
      if (!(error instanceof BaseError)) return { ok: false, error: String(error) };
      // shortMessage alone can be vague ("Transaction creation failed"); details names the cause.
      const detail = error.details && error.details !== error.shortMessage ? `: ${error.details}` : "";
      return { ok: false, error: `${error.shortMessage.replace(/\.$/, "")}${detail}`.slice(0, 300) };
    }
  }

  /** Builds and signs, but sends nothing yet. If this throws, nothing left the wallet. */
  async sign(tx: { to: Address; data?: Hex; value: bigint }): Promise<{ raw: Hex; hash: Hash }> {
    const request = await this.walletClient.prepareTransactionRequest({ to: tx.to, data: tx.data, value: tx.value });
    const raw = await this.walletClient.signTransaction(request);
    return { raw, hash: keccak256(raw) };
  }

  /**
   * "not_sent" only when the node clearly refused the transaction. A lost connection proves nothing:
   * the transaction may be on its way, so that is "unknown".
   */
  async broadcast(signed: { raw: Hex; hash: Hash }): Promise<{ status: "success" | "reverted" | "pending" } | { status: "not_sent" | "unknown"; error: string }> {
    const { raw, hash } = signed;
    try {
      await this.publicClient.sendRawTransaction({ serializedTransaction: raw });
    } catch (error) {
      const known = await this.publicClient.getTransaction({ hash }).then(() => true, () => false);
      if (!known) {
        const refusal = error instanceof BaseError ? error.walk((e) => e instanceof RpcRequestError) : null;
        const message = error instanceof BaseError ? error.details || error.shortMessage : String(error);
        // These come back when an automatic retry hits a node that already has the transaction.
        const maybeSent = !refusal || /already known|already imported|nonce too low/i.test(message);
        return { status: maybeSent ? "unknown" : "not_sent", error: message.slice(0, 300) };
      }
    }
    try {
      const receipt = await this.publicClient.waitForTransactionReceipt({ hash, timeout: 60_000 });
      return { status: receipt.status };
    } catch {
      return { status: "pending" };
    }
  }

  async ethBalance(): Promise<bigint> {
    return this.publicClient.getBalance({ address: this.address });
  }

  async tokenInfo(token: Address): Promise<{ symbol: string; decimals: number; balance: bigint }> {
    const [symbol, decimals, balance] = await Promise.all([
      this.publicClient.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }),
      this.publicClient.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
      this.publicClient.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [this.address] }),
    ]);
    return { symbol, decimals, balance };
  }
}
