// Must be the first import: ES module imports are hoisted and evaluated before any
// other top-level code, so `./backend/stellar` (which reads process.env at module
// scope) would otherwise run before a later `dotenv.config()` call ever fires.
import "dotenv/config";

import express from "express";
import cors from "cors";
import { GoogleGenAI } from "@google/genai";

import {
  listInvoices,
  getInvoice,
  insertDraftInvoice,
  markDeposited,
  markFulfilled,
  markRefunded,
  type InvoiceRecord,
} from "./backend/db";
import { getOrCreateMerchantKeypair, depositEscrow, releaseEscrow, refundEscrow } from "./backend/stellar";

const DEFAULT_LOCK_SECONDS = 120; // demo/testnet timelock; production would use 72h

function toApiInvoice(rec: InvoiceRecord) {
  return {
    id: rec.id,
    recipientName: rec.recipientName,
    amountDue: rec.amountDue,
    currency: rec.currency,
    purpose: rec.purpose,
    merchantName: rec.merchantName,
    merchantAddress: rec.merchantAddress,
    status: rec.status,
    timestamp: rec.timestamp,
    gasFeeStellar: rec.gasFeeStellar ?? 0.0125,
    digitalReceiptId: rec.digitalReceiptId,
    prepaidToken: rec.prepaidToken,
    sourceAsset: rec.sourceAsset,
    sourceAmount: rec.sourceAmount,
    releaseTimestamp: rec.releaseTimestamp ? rec.releaseTimestamp * 1000 : undefined,
    depositTxHash: rec.depositTxHash,
    releaseTxHash: rec.releaseTxHash,
    refundTxHash: rec.refundTxHash,
  };
}

const PORT = Number(process.env.PORT) || 3000;
const app = express();

app.use(cors());
app.use(express.json());

// Initialize Gemini SDK with User-Agent header and API key check
let ai: GoogleGenAI | null = null;
const apiKey = process.env.GEMINI_API_KEY;

if (apiKey && apiKey !== "MY_GEMINI_API_KEY") {
  try {
    ai = new GoogleGenAI({
      apiKey: apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
    console.log("Gemini API initialized successfully");
  } catch (err) {
    console.error("Failed to initialize Gemini API client:", err);
  }
} else {
  console.log("No valid GEMINI_API_KEY found, running in simulator mode for AI assistance");
}

// Simulated Stellar path payment search (display-only FX quote; settlement is real)
app.post("/api/stellar/path", (req, res) => {
  const { sourceAsset, sourceAmount, targetAsset } = req.body;
  if (!sourceAsset || !sourceAmount || !targetAsset) {
    res.status(400).json({ error: "Missing required parameters" });
    return;
  }

  const amount = parseFloat(sourceAmount) || 100;
  let rate = 1.0;
  let intermediate = "USDC";

  if (sourceAsset === "GBP" && targetAsset === "NGN") {
    rate = 1950.45;
    intermediate = "USDC";
  } else if (sourceAsset === "EUR" && targetAsset === "NGN") {
    rate = 1630.20;
    intermediate = "USDC";
  } else if (sourceAsset === "USD" && targetAsset === "NGN") {
    rate = 1510.00;
    intermediate = "USDC";
  } else if (sourceAsset === "CAD" && targetAsset === "NGN") {
    rate = 1110.15;
    intermediate = "USDC";
  } else if (sourceAsset === "GBP" && targetAsset === "KES") {
    rate = 165.50;
    intermediate = "USDC";
  } else if (sourceAsset === "EUR" && targetAsset === "KES") {
    rate = 138.20;
    intermediate = "USDC";
  } else if (sourceAsset === "USD" && targetAsset === "KES") {
    rate = 129.00;
    intermediate = "USDC";
  } else if (sourceAsset === "CAD" && targetAsset === "KES") {
    rate = 94.60;
    intermediate = "USDC";
  } else if (sourceAsset === "GBP" && targetAsset === "GHS") {
    rate = 19.45;
    intermediate = "USDC";
  } else if (sourceAsset === "EUR" && targetAsset === "GHS") {
    rate = 16.25;
    intermediate = "USDC";
  } else if (sourceAsset === "USD" && targetAsset === "GHS") {
    rate = 15.10;
    intermediate = "USDC";
  } else if (sourceAsset === "CAD" && targetAsset === "GHS") {
    rate = 11.05;
    intermediate = "USDC";
  } else {
    rate = 1250.00;
  }

  const outputAmount = amount * rate;
  const path = [
    { asset: sourceAsset, amount: amount },
    { asset: "USDC (Stellar SDEX)", amount: amount * (sourceAsset === "GBP" ? 1.28 : sourceAsset === "EUR" ? 1.09 : 1) },
    { asset: targetAsset, amount: outputAmount }
  ];

  res.json({
    rate,
    outputAmount: parseFloat(outputAmount.toFixed(2)),
    slippage: 0.15,
    route: path,
    timestamp: new Date().toISOString()
  });
});

// List all invoices/escrows (source of truth the frontend fetches on mount)
app.get("/api/invoices", (req, res) => {
  res.json({ invoices: listInvoices().map(toApiInvoice) });
});

// Poll a single invoice/escrow's status
app.get("/api/escrow/:invoiceId", (req, res) => {
  const invoice = getInvoice(req.params.invoiceId);
  if (!invoice) {
    res.status(404).json({ error: "Invoice not found" });
    return;
  }
  res.json({ invoice: toApiInvoice(invoice) });
});

// Real testnet deposit: locks placeholder BEAMX funds into the deployed BeamEscrow contract
app.post("/api/escrow/deposit", async (req, res) => {
  const {
    recipientName,
    amountDue,
    currency,
    purpose,
    merchantName,
    merchantAddress,
    sourceAsset,
    sourceAmount,
    lockSeconds,
  } = req.body;

  if (!recipientName || !amountDue || !currency || !purpose || !merchantName) {
    res.status(400).json({ error: "Missing required invoice fields" });
    return;
  }

  const invoiceId = "INV-" + Math.floor(Math.random() * 90000 + 10000);
  const lock = Number(lockSeconds) > 0 ? Number(lockSeconds) : DEFAULT_LOCK_SECONDS;

  try {
    insertDraftInvoice({
      id: invoiceId,
      recipientName,
      amountDue,
      currency,
      purpose,
      merchantName,
      merchantAddress: merchantAddress || "",
      sourceAsset,
      sourceAmount,
      gasFeeStellar: 0.0125,
    });

    const merchantKey = await getOrCreateMerchantKeypair(merchantName);
    const { txHash, releaseTimestamp } = await depositEscrow({
      invoiceId,
      amount: amountDue,
      merchantPublicKey: merchantKey.publicKey,
      lockSeconds: lock,
    });

    markDeposited(invoiceId, {
      contractId: process.env.BEAM_ESCROW_CONTRACT_ID!,
      tokenContractId: process.env.BEAM_TOKEN_CONTRACT_ID!,
      senderPubkey: process.env.BEAM_SENDER_PUBLIC_KEY!,
      merchantPubkey: merchantKey.publicKey,
      oraclePubkey: process.env.BEAM_ORACLE_PUBLIC_KEY!,
      lockSeconds: lock,
      releaseTimestamp,
      depositTxHash: txHash,
    });

    res.json({ success: true, invoice: toApiInvoice(getInvoice(invoiceId)!) });
  } catch (err: any) {
    console.error("Escrow deposit failed:", err);
    res.status(502).json({ error: "Escrow deposit failed", detail: err.message });
  }
});

// Real testnet release: oracle-signed call, pays the merchant and mints a receipt id from the real tx hash
app.post("/api/escrow/release", async (req, res) => {
  const { invoiceId, fulfillmentNote } = req.body;
  const invoice = getInvoice(invoiceId);
  if (!invoice) {
    res.status(404).json({ error: "Invoice not found" });
    return;
  }
  if (invoice.status !== "DEPOSITED") {
    res.status(409).json({ error: `Invoice is ${invoice.status}, not DEPOSITED` });
    return;
  }

  try {
    const { txHash } = await releaseEscrow({ invoiceId, fulfillmentNote: fulfillmentNote || "" });
    const digitalReceiptId = "SBT-" + txHash.slice(0, 8).toUpperCase();

    let prepaidToken: string | undefined;
    if (invoice.purpose === "Utility Bill") {
      const parts = Array.from({ length: 5 }, () => Math.floor(1000 + Math.random() * 9000));
      prepaidToken = parts.join("-");
    }

    markFulfilled(invoiceId, { releaseTxHash: txHash, digitalReceiptId, prepaidToken });
    res.json({ success: true, invoice: toApiInvoice(getInvoice(invoiceId)!) });
  } catch (err: any) {
    console.error("Escrow release failed:", err);
    res.status(502).json({ error: "Escrow release failed", detail: err.message });
  }
});

// Real testnet refund: sender-signed clawback, only allowed once the on-chain timelock has elapsed
app.post("/api/escrow/refund", async (req, res) => {
  const { invoiceId } = req.body;
  const invoice = getInvoice(invoiceId);
  if (!invoice) {
    res.status(404).json({ error: "Invoice not found" });
    return;
  }
  if (invoice.status !== "DEPOSITED") {
    res.status(409).json({ error: `Invoice is ${invoice.status}, not DEPOSITED` });
    return;
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (invoice.releaseTimestamp === undefined || nowSeconds < invoice.releaseTimestamp) {
    res.status(409).json({
      error: "Clawback timelock still active",
      releaseTimestamp: (invoice.releaseTimestamp ?? 0) * 1000,
    });
    return;
  }

  try {
    const { txHash } = await refundEscrow({ invoiceId });
    markRefunded(invoiceId, { refundTxHash: txHash });
    res.json({ success: true, invoice: toApiInvoice(getInvoice(invoiceId)!) });
  } catch (err: any) {
    console.error("Escrow refund failed:", err);
    res.status(502).json({ error: "Escrow refund failed", detail: err.message });
  }
});

// AI scanner and assistant using Gemini (with fallback)
app.post("/api/gemini/scancopilot", async (req, res) => {
  const { prompt, context, type } = req.body;
  if (!prompt) {
    res.status(400).json({ error: "Prompt is required" });
    return;
  }

  if (ai) {
    try {
      const systemInstruction = type === "scanner"
        ? "You are an AI Invoice OCR Scanner for BEAM Purpose-Bound Money. Parse raw text invoice inputs into a JSON containing: studentName/recipientName, invoiceId, amountDue, targetAsset (NGN, KES, or GHS), purpose (e.g. 'School Fees', 'Utility', 'Medical'), merchantName, and merchantAddress (Stellar public key, simulate if missing e.g. G...)."
        : "You are the BEAM Smart Contracts & Stellar Path Payments Coach. Explain Soroban smart contracts, Stellar path payments, multi-sig SplitBeam or ZK Ledger privacy mechanisms simply and visually. Highlight how BEAM solves the trust gap.";

      const response = await ai.models.generateContent({
        model: "gemini-3.5-flash",
        contents: prompt,
        config: {
          systemInstruction,
          temperature: type === "scanner" ? 0.2 : 0.7,
        }
      });

      res.json({
        success: true,
        text: response.text || "No response received",
        source: "Gemini AI"
      });
      return;
    } catch (err: any) {
      console.error("Gemini call error, falling back to simulator:", err.message);
    }
  }

  console.log("Using simulated response generator for Prompt:", prompt);
  let responseText = "";

  if (type === "scanner") {
    const text = prompt.toLowerCase();
    let name = "Emeka Okafor";
    let amount = "320,000 NGN";
    let school = "Greenwood High School, Lagos";
    let category = "School Fees";
    let targetCurrency = "NGN";

    if (text.includes("accra") || text.includes("ghs") || text.includes("ghana")) {
      school = "Accra Technical Academy";
      category = "School Fees";
      name = "Kofi Mensah";
      amount = "4,500 GHS";
      targetCurrency = "GHS";
    } else if (text.includes("secondary") || text.includes("high school")) {
      school = "Lagos International Academy";
      name = "Chidi Benson";
      amount = "450,000 NGN";
    } else if (text.includes("electricity") || text.includes("ekedc") || text.includes("power")) {
      school = "Eko Electricity Distribution (EKEDC)";
      category = "Utility Bill";
      name = "Musa Ibrahim";
      amount = "25,000 NGN";
    } else if (text.includes("medical") || text.includes("hospital") || text.includes("clinic")) {
      school = "St. Nicholas Medical Center, Victoria Island";
      category = "Medical Cost";
      name = "Amina Bello";
      amount = "120,000 NGN";
    }

    responseText = JSON.stringify({
      recipientName: name,
      invoiceId: "INV-" + Math.floor(Math.random() * 90000 + 10000),
      amountDue: amount,
      targetAsset: targetCurrency,
      purpose: category,
      merchantName: school,
      merchantAddress: "GA" + Array.from({length: 54}, () => "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"[Math.floor(Math.random() * 36)]).join(""),
      isSimulated: true
    }, null, 2);
  } else {
    const q = prompt.toLowerCase();
    if (q.includes("escrow") || q.includes("soroban")) {
      responseText = "### **Soroban Escrow Mechanics**\n\nThe `BeamEscrow.soroban` contract acts as an immutable on-chain arbiter. When your path payment completes, funds lock instantly in the contract's balance rather than routing to the merchant's wallet immediately.\n\n* **Safe Hold**: Funds stay secure until either: \n  1. The **Merchant** provides verifiable cryptographic receipt metadata.\n  2. An **Automated Oracle** verifies delivery (e.g. school registration confirmation or prepaid electric API feedback).\n* **Clawback Timelock**: If 72 hours pass without fulfillment, the contract opens a `refund()` function, allowing the sender to reclaim 100% of the funds. This completely bridges the trust gap!";
    } else if (q.includes("zk") || q.includes("privacy") || q.includes("sister")) {
      responseText = "### **The ZK Family Ledger & Commitment Hashes**\n\nBEAM provides family privacy on-chain using **Hash Commitments**. Sibling financial statuses are sensitive, and sharing exact remittance volumes can trigger family tensions. \n\n* **How it works**: Sibling contributors submit their shares to `SplitBeam.soroban` along with a hidden seed. The contract records `has_contributed = true` and stores the cryptographic hash of the contribution.\n* **Verifiability**: The smart contract verifies that the accumulated hidden values sum up to the total invoice amount using zk-style math commitments. The public dashboard simply renders a secure progress meter (e.g., *'75% of school tuition covered'*) without revealing individual contributions!";
    } else if (q.includes("path") || q.includes("swap") || q.includes("gbp")) {
      responseText = "### **Atomic One-Hop Path Payments**\n\nStellar's native decentralized exchange (SDEX) lets you perform atomic path payments. This means your **GBP** is automatically traded through an AMM pool or orderbook into **USDC**, and instantly swapped into **NGN** to fund the school fee contract in a single transaction.\n\n* **Atomicity**: If liquidity is insufficient or rate shifts violate your **1% slippage** ceiling, the whole transaction fails. Your GBP never leaves your wallet, preventing any 'stuck' currency states.";
    } else {
      responseText = "### **BEAM Purpose-Bound Money Platform**\n\nBEAM is a revolution in remittances. It turns unstructured cash transfers into structured, purpose-bound economic support.\n\n* **Guaranteed Spending**: Funds can only be released to verified schools, energy providers, or health institutions.\n* **Zero Friction**: Senders send local currency (GBP/EUR), which flows atomically into a locked Soroban escrow, settling instantly in the destination asset (NGN/KES).\n\n*Select another question or scan an invoice to see the live contract bindings!*";
    }
  }

  res.json({
    success: true,
    text: responseText,
    source: "BEAM Local Engine (Simulator Mode)"
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`BEAM PBM API running on port ${PORT}`);
});
