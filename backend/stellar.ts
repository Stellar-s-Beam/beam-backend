import {
  contract,
  Keypair,
  TransactionBuilder,
  BASE_FEE,
  Asset,
  Operation,
  Horizon,
} from "@stellar/stellar-sdk";
import type { SignTransaction } from "@stellar/stellar-sdk/contract";
import { getCustodialKey, saveCustodialKey } from "./db.js";

const RPC_URL = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
const NETWORK_PASSPHRASE =
  process.env.STELLAR_NETWORK_PASSPHRASE || "Test SDF Network ; September 2015";
const FRIENDBOT_URL = process.env.STELLAR_FRIENDBOT_URL || "https://friendbot.stellar.org";
const HORIZON_URL = "https://horizon-testnet.stellar.org";

const ESCROW_CONTRACT_ID = process.env.BEAM_ESCROW_CONTRACT_ID!;
const TOKEN_CONTRACT_ID = process.env.BEAM_TOKEN_CONTRACT_ID!;
const ASSET_CODE = process.env.BEAM_ASSET_CODE || "BEAMX";
const ISSUER_PUBLIC_KEY = process.env.BEAM_ISSUER_PUBLIC_KEY!;

const SENDER_PUBLIC_KEY = process.env.BEAM_SENDER_PUBLIC_KEY!;
const SENDER_SECRET_KEY = process.env.BEAM_SENDER_SECRET_KEY!;
const ORACLE_PUBLIC_KEY = process.env.BEAM_ORACLE_PUBLIC_KEY!;
const ORACLE_SECRET_KEY = process.env.BEAM_ORACLE_SECRET_KEY!;

const horizon = new Horizon.Server(HORIZON_URL);

function signerFor(secretKey: string): SignTransaction {
  const keypair = Keypair.fromSecret(secretKey);
  return async (xdr: string, opts) => {
    const passphrase = opts?.networkPassphrase || NETWORK_PASSPHRASE;
    const tx = TransactionBuilder.fromXDR(xdr, passphrase);
    tx.sign(keypair);
    return { signedTxXdr: tx.toXDR(), signerAddress: keypair.publicKey() };
  };
}

const senderSigner = signerFor(SENDER_SECRET_KEY);
const oracleSigner = signerFor(ORACLE_SECRET_KEY);

// The generated contract.Client attaches methods dynamically from the on-chain
// contract spec, so TypeScript can't see them on the base Client type. This
// interface just names the shape of BeamEscrow's own exported functions so calls
// below are typed, without needing a full `stellar contract bindings typescript` build.
interface EscrowState {
  invoice_id: string;
  amount: bigint;
  token_address: string;
  sender: string;
  merchant: string;
  oracle: string;
  status: number;
  release_timestamp: bigint;
  fulfillment_note: string;
}

interface BeamEscrowClient {
  deposit(
    args: {
      invoice_id: string;
      amount: bigint;
      token: string;
      sender: string;
      merchant: string;
      oracle: string;
      lock_seconds: bigint;
    },
    options?: contract.MethodOptions
  ): Promise<contract.AssembledTransaction<EscrowState>>;
  release(
    args: { invoice_id: string; fulfillment_note: string },
    options?: contract.MethodOptions
  ): Promise<contract.AssembledTransaction<EscrowState>>;
  refund(
    args: { invoice_id: string },
    options?: contract.MethodOptions
  ): Promise<contract.AssembledTransaction<EscrowState>>;
}

let cachedClient: BeamEscrowClient | null = null;
async function getEscrowClient(): Promise<BeamEscrowClient> {
  if (!cachedClient) {
    const client = await contract.Client.from({
      contractId: ESCROW_CONTRACT_ID,
      networkPassphrase: NETWORK_PASSPHRASE,
      rpcUrl: RPC_URL,
    });
    cachedClient = client as unknown as BeamEscrowClient;
  }
  return cachedClient;
}

async function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Every biller needs its own funded testnet keypair with a BEAMX trustline before
 * it can receive an escrow release. Created lazily on first use and cached in
 * custodial_keys so repeat invoices for the same merchant reuse the same address.
 */
export async function getOrCreateMerchantKeypair(
  merchantName: string
): Promise<{ publicKey: string; secretKey: string }> {
  const role = `merchant:${merchantName}`;
  const existing = getCustodialKey(role);
  if (existing) return existing;

  const keypair = Keypair.random();

  const fundRes = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(keypair.publicKey())}`);
  if (!fundRes.ok) {
    throw new Error(`Friendbot funding failed for ${keypair.publicKey()}: ${await fundRes.text()}`);
  }

  let account;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      account = await horizon.loadAccount(keypair.publicKey());
      break;
    } catch {
      await sleep(1000);
    }
  }
  if (!account) throw new Error(`Newly funded account ${keypair.publicKey()} never became visible`);

  const trustTx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      Operation.changeTrust({
        asset: new Asset(ASSET_CODE, ISSUER_PUBLIC_KEY),
      })
    )
    .setTimeout(60)
    .build();
  trustTx.sign(keypair);
  await horizon.submitTransaction(trustTx);

  saveCustodialKey(role, keypair.publicKey(), keypair.secret());
  return { publicKey: keypair.publicKey(), secretKey: keypair.secret() };
}

export async function depositEscrow(params: {
  invoiceId: string;
  amount: number; // whole BEAMX-equivalent units, 1:1 stand-in for the display currency amount
  merchantPublicKey: string;
  lockSeconds: number;
}): Promise<{ txHash: string; releaseTimestamp: number }> {
  const client = await getEscrowClient();
  const tx = await client.deposit(
    {
      invoice_id: params.invoiceId,
      amount: BigInt(Math.round(params.amount)),
      token: TOKEN_CONTRACT_ID,
      sender: SENDER_PUBLIC_KEY,
      merchant: params.merchantPublicKey,
      oracle: ORACLE_PUBLIC_KEY,
      lock_seconds: BigInt(params.lockSeconds),
    },
    { publicKey: SENDER_PUBLIC_KEY, signTransaction: senderSigner }
  );
  const sent = await tx.signAndSend();
  const state: any = sent.result;
  const hash = sent.sendTransactionResponse?.hash;
  if (!hash) throw new Error("deposit succeeded but no transaction hash was returned");
  return { txHash: hash, releaseTimestamp: Number(state.release_timestamp) };
}

export async function releaseEscrow(params: {
  invoiceId: string;
  fulfillmentNote: string;
}): Promise<{ txHash: string }> {
  const client = await getEscrowClient();
  const tx = await client.release(
    { invoice_id: params.invoiceId, fulfillment_note: params.fulfillmentNote },
    { publicKey: ORACLE_PUBLIC_KEY, signTransaction: oracleSigner }
  );
  const sent = await tx.signAndSend();
  const hash = sent.sendTransactionResponse?.hash;
  if (!hash) throw new Error("release succeeded but no transaction hash was returned");
  return { txHash: hash };
}

export async function refundEscrow(params: { invoiceId: string }): Promise<{ txHash: string }> {
  const client = await getEscrowClient();
  const tx = await client.refund(
    { invoice_id: params.invoiceId },
    { publicKey: SENDER_PUBLIC_KEY, signTransaction: senderSigner }
  );
  const sent = await tx.signAndSend();
  const hash = sent.sendTransactionResponse?.hash;
  if (!hash) throw new Error("refund succeeded but no transaction hash was returned");
  return { txHash: hash };
}
