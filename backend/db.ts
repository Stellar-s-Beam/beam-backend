import { DatabaseSync } from "node:sqlite";
import path from "path";
import fs from "fs";

const dataDir = path.join(process.cwd(), "data");
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const db = new DatabaseSync(path.join(dataDir, "beam.sqlite"));

db.exec(`
  CREATE TABLE IF NOT EXISTS invoices (
    id TEXT PRIMARY KEY,
    recipient_name TEXT NOT NULL,
    amount_due REAL NOT NULL,
    currency TEXT NOT NULL,
    purpose TEXT NOT NULL,
    merchant_name TEXT NOT NULL,
    merchant_address TEXT NOT NULL,
    status TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    source_asset TEXT,
    source_amount REAL,
    gas_fee_stellar REAL,
    digital_receipt_id TEXT,
    prepaid_token TEXT
  );

  CREATE TABLE IF NOT EXISTS escrows (
    invoice_id TEXT PRIMARY KEY REFERENCES invoices(id),
    contract_id TEXT NOT NULL,
    token_contract_id TEXT NOT NULL,
    sender_pubkey TEXT NOT NULL,
    merchant_pubkey TEXT NOT NULL,
    oracle_pubkey TEXT NOT NULL,
    lock_seconds INTEGER NOT NULL,
    release_timestamp INTEGER NOT NULL,
    deposit_tx_hash TEXT,
    release_tx_hash TEXT,
    refund_tx_hash TEXT
  );

  CREATE TABLE IF NOT EXISTS custodial_keys (
    role TEXT PRIMARY KEY,
    public_key TEXT NOT NULL,
    secret_key TEXT NOT NULL
  );
`);

export interface InvoiceRecord {
  id: string;
  recipientName: string;
  amountDue: number;
  currency: "NGN" | "KES" | "GHS";
  purpose: "School Fees" | "Utility Bill" | "Medical Cost";
  merchantName: string;
  merchantAddress: string;
  status: "DRAFT" | "DEPOSITED" | "FULFILLED" | "REFUNDED";
  timestamp: string;
  sourceAsset?: string;
  sourceAmount?: number;
  gasFeeStellar?: number;
  digitalReceiptId?: string;
  prepaidToken?: string;
  // escrow fields (present once deposited)
  contractId?: string;
  tokenContractId?: string;
  senderPubkey?: string;
  merchantPubkey?: string;
  oraclePubkey?: string;
  lockSeconds?: number;
  releaseTimestamp?: number; // unix seconds
  depositTxHash?: string;
  releaseTxHash?: string;
  refundTxHash?: string;
}

function rowToRecord(row: any): InvoiceRecord {
  return {
    id: row.id,
    recipientName: row.recipient_name,
    amountDue: row.amount_due,
    currency: row.currency,
    purpose: row.purpose,
    merchantName: row.merchant_name,
    merchantAddress: row.merchant_address,
    status: row.status,
    timestamp: row.timestamp,
    sourceAsset: row.source_asset ?? undefined,
    sourceAmount: row.source_amount ?? undefined,
    gasFeeStellar: row.gas_fee_stellar ?? undefined,
    digitalReceiptId: row.digital_receipt_id ?? undefined,
    prepaidToken: row.prepaid_token ?? undefined,
    contractId: row.contract_id ?? undefined,
    tokenContractId: row.token_contract_id ?? undefined,
    senderPubkey: row.sender_pubkey ?? undefined,
    merchantPubkey: row.merchant_pubkey ?? undefined,
    oraclePubkey: row.oracle_pubkey ?? undefined,
    lockSeconds: row.lock_seconds ?? undefined,
    releaseTimestamp: row.release_timestamp ?? undefined,
    depositTxHash: row.deposit_tx_hash ?? undefined,
    releaseTxHash: row.release_tx_hash ?? undefined,
    refundTxHash: row.refund_tx_hash ?? undefined,
  };
}

const SELECT_JOINED = `
  SELECT i.*, e.contract_id, e.token_contract_id, e.sender_pubkey, e.merchant_pubkey,
         e.oracle_pubkey, e.lock_seconds, e.release_timestamp, e.deposit_tx_hash,
         e.release_tx_hash, e.refund_tx_hash
  FROM invoices i LEFT JOIN escrows e ON e.invoice_id = i.id
`;

export function listInvoices(): InvoiceRecord[] {
  const rows = db.prepare(`${SELECT_JOINED} ORDER BY i.timestamp DESC`).all();
  return rows.map(rowToRecord);
}

export function getInvoice(id: string): InvoiceRecord | undefined {
  const row = db.prepare(`${SELECT_JOINED} WHERE i.id = ?`).get(id);
  return row ? rowToRecord(row) : undefined;
}

export function insertDraftInvoice(inv: {
  id: string;
  recipientName: string;
  amountDue: number;
  currency: string;
  purpose: string;
  merchantName: string;
  merchantAddress: string;
  sourceAsset?: string;
  sourceAmount?: number;
  gasFeeStellar?: number;
}): void {
  db.prepare(
    `INSERT INTO invoices
      (id, recipient_name, amount_due, currency, purpose, merchant_name, merchant_address,
       status, timestamp, source_asset, source_amount, gas_fee_stellar)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?, ?)`
  ).run(
    inv.id,
    inv.recipientName,
    inv.amountDue,
    inv.currency,
    inv.purpose,
    inv.merchantName,
    inv.merchantAddress,
    new Date().toISOString(),
    inv.sourceAsset ?? null,
    inv.sourceAmount ?? null,
    inv.gasFeeStellar ?? null
  );
}

export function markDeposited(
  invoiceId: string,
  escrow: {
    contractId: string;
    tokenContractId: string;
    senderPubkey: string;
    merchantPubkey: string;
    oraclePubkey: string;
    lockSeconds: number;
    releaseTimestamp: number;
    depositTxHash: string;
  }
): void {
  db.prepare(`UPDATE invoices SET status = 'DEPOSITED' WHERE id = ?`).run(invoiceId);
  db.prepare(
    `INSERT INTO escrows
      (invoice_id, contract_id, token_contract_id, sender_pubkey, merchant_pubkey,
       oracle_pubkey, lock_seconds, release_timestamp, deposit_tx_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    invoiceId,
    escrow.contractId,
    escrow.tokenContractId,
    escrow.senderPubkey,
    escrow.merchantPubkey,
    escrow.oraclePubkey,
    escrow.lockSeconds,
    escrow.releaseTimestamp,
    escrow.depositTxHash
  );
}

export function markFulfilled(
  invoiceId: string,
  data: { releaseTxHash: string; digitalReceiptId: string; prepaidToken?: string }
): void {
  db.prepare(
    `UPDATE invoices SET status = 'FULFILLED', digital_receipt_id = ?, prepaid_token = ? WHERE id = ?`
  ).run(data.digitalReceiptId, data.prepaidToken ?? null, invoiceId);
  db.prepare(`UPDATE escrows SET release_tx_hash = ? WHERE invoice_id = ?`).run(
    data.releaseTxHash,
    invoiceId
  );
}

export function markRefunded(invoiceId: string, data: { refundTxHash: string }): void {
  db.prepare(`UPDATE invoices SET status = 'REFUNDED' WHERE id = ?`).run(invoiceId);
  db.prepare(`UPDATE escrows SET refund_tx_hash = ? WHERE invoice_id = ?`).run(
    data.refundTxHash,
    invoiceId
  );
}

export function getCustodialKey(role: string): { publicKey: string; secretKey: string } | undefined {
  const row: any = db.prepare(`SELECT public_key, secret_key FROM custodial_keys WHERE role = ?`).get(role);
  return row ? { publicKey: row.public_key, secretKey: row.secret_key } : undefined;
}

export function saveCustodialKey(role: string, publicKey: string, secretKey: string): void {
  db.prepare(
    `INSERT INTO custodial_keys (role, public_key, secret_key) VALUES (?, ?, ?)
     ON CONFLICT(role) DO UPDATE SET public_key = excluded.public_key, secret_key = excluded.secret_key`
  ).run(role, publicKey, secretKey);
}
