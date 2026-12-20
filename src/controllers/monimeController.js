import crypto from "crypto";
import User from "../models/user.js";
import Transaction from "../models/transaction.js";

const MONIME_API_BASE = "https://api.monime.io/v1";
const MONIME_API_VERSION = "caph.2025-08-23";

function parseSignatureHeader(header) {
  return Object.fromEntries(
    header.split(",").map((part) => {
      const [key, ...value] = part.split("=");
      return [key.trim(), value.join("=").trim()];
    })
  );
}

export function verifyMonimeSignature(rawBody, signatureHeader, secret) {
  if (!signatureHeader) {
    return { valid: false, reason: "Missing monime-signature header" };
  }

  const { t, v1 } = parseSignatureHeader(signatureHeader);
  if (!t || !v1) {
    return { valid: false, reason: "Malformed monime-signature header" };
  }

  if (!/^\d+$/.test(t)) {
    return { valid: false, reason: "Malformed timestamp" };
  }

  const timestamp = Number(t);
  const now = Math.floor(Date.now() / 1000);
  if (now - timestamp > 300 || timestamp - now > 60) {
    return { valid: false, reason: "Timestamp outside tolerance" };
  }

  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${t}_`)
    .update(rawBody)
    .digest();

  const received = Buffer.from(v1, "base64");

  if (
    received.length !== expected.length ||
    !crypto.timingSafeEqual(received, expected)
  ) {
    return { valid: false, reason: "Invalid signature" };
  }

  return { valid: true };
}

async function fetchMonimePaymentCode(id) {
  const spaceId = process.env.MONIME_SPACE_ID;
  const apiKey = process.env.MONIME_API_KEY;
  if (!spaceId || !apiKey) {
    throw new Error("Missing MONIME_SPACE_ID or MONIME_API_KEY");
  }

  const response = await fetch(
    `${MONIME_API_BASE}/payment-codes/${encodeURIComponent(id)}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Monime-Space-Id": spaceId,
        "Monime-Version": MONIME_API_VERSION,
      },
    }
  );

  const data = await response.json();
  if (!response.ok || !data.success || !data.result) {
    throw new Error(data.error?.message || "Failed to fetch payment code");
  }
  return data.result;
}

async function fetchMonimePayout(id) {
  const spaceId = process.env.MONIME_SPACE_ID;
  const apiKey = process.env.MONIME_PAYOUT_API_KEY || process.env.MONIME_API_KEY;
  if (!spaceId || !apiKey) {
    throw new Error("Missing MONIME_SPACE_ID or MONIME_PAYOUT_API_KEY/MONIME_API_KEY");
  }

  const response = await fetch(
    `${MONIME_API_BASE}/payouts/${encodeURIComponent(id)}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Monime-Space-Id": spaceId,
        "Monime-Version": MONIME_API_VERSION,
      },
    }
  );

  const data = await response.json();
  if (!response.ok || !data.success || !data.result) {
    throw new Error(data.error?.message || "Failed to fetch payout");
  }
  return data.result;
}

function normalizeSierraLeoneMobile(rawMobile) {
  const digits = String(rawMobile || "").replace(/\D/g, "");
  if (digits.length === 8) return digits;
  if (digits.length === 9 && digits.startsWith("0")) return digits.slice(1);
  if (digits.length === 11 && digits.startsWith("232")) return digits.slice(3);
  return null;
}

/**
 * Create a Monime caph.2025-08-23 Payout (`POST /v1/payouts`) from gameserver.
 * Protected by `x-api-secret` matching `GAMESERVER_API_SECRET`.
 */
export const createMonimePayout = async (req, res) => {
  const expectedSecret = process.env.GAMESERVER_API_SECRET;
  if (!expectedSecret) {
    return res.status(500).json({ success: false, error: "GAMESERVER_API_SECRET not configured" });
  }
  const providedSecret = req.headers["x-api-secret"];
  if (
    typeof providedSecret !== "string" ||
    providedSecret.length !== expectedSecret.length ||
    !crypto.timingSafeEqual(Buffer.from(providedSecret), Buffer.from(expectedSecret))
  ) {
    return res.status(401).json({ success: false, error: "Unauthorized" });
  }

  const spaceId = process.env.MONIME_SPACE_ID;
  const apiKey = process.env.MONIME_PAYOUT_API_KEY || process.env.MONIME_API_KEY;
  if (!spaceId || !apiKey) {
    return res.status(500).json({ success: false, error: "Missing Monime payout credentials" });
  }

  let deductedUserId = null;
  let deductedAmount = 0;
  let pendingTxId = null;

  try {
    const { userId, amount, mobile, provider, fullName } = req.body || {};
    const numAmount = Number(amount);
    if (!userId || !Number.isFinite(numAmount) || numAmount < 10 || numAmount > 100000) {
      return res.status(400).json({ success: false, message: "Valid userId and amount (10 - 100000 SLE) required" });
    }
    const roundedAmount = Math.round(numAmount * 100) / 100;

    if (!["m17", "m18"].includes(provider)) {
      return res.status(400).json({ success: false, message: "Invalid provider. Allowed: m17, m18" });
    }

    const cleanMobile = normalizeSierraLeoneMobile(mobile);
    if (!cleanMobile) {
      return res.status(400).json({ success: false, message: "Valid 8-digit Sierra Leone mobile number required" });
    }

    // Atomically deduct balance before calling Monime
    const updatedUser = await User.findOneAndUpdate(
      { clerkId: userId, balance: { $gte: roundedAmount } },
      { $inc: { balance: -roundedAmount } },
      { new: true }
    );
    if (!updatedUser) {
      return res.status(400).json({ success: false, message: "Insufficient balance or user not found" });
    }

    deductedUserId = updatedUser._id;
    deductedAmount = roundedAmount;

    const tx = await Transaction.create({
      userId: updatedUser._id,
      type: "withdraw",
      amount: roundedAmount,
      mobile: cleanMobile,
      provider,
      status: "pending",
      refunded: false,
    });
    pendingTxId = tx._id;

    // Monime caph.2025-08-23 POST /v1/payouts payload
    const monimePayload = {
      amount: {
        currency: "SLE",
        value: Math.round(roundedAmount * 100),
      },
      destination: {
        type: "momo",
        providerId: provider,
        phoneNumber: `+232${cleanMobile}`,
      },
      metadata: {
        amount: roundedAmount.toString(),
        name: fullName || updatedUser.username || "Color Win User",
        userId,
        mobile: cleanMobile,
        provider,
        transactionId: tx._id.toString(),
      },
    };

    if (process.env.MONIME_FINANCIAL_ACCOUNT_ID) {
      monimePayload.source = {
        financialAccountId: process.env.MONIME_FINANCIAL_ACCOUNT_ID,
      };
    }

    const response = await fetch(`${MONIME_API_BASE}/payouts`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Monime-Space-Id": spaceId,
        "Monime-Version": MONIME_API_VERSION,
        "Idempotency-Key": crypto.randomUUID(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(monimePayload),
    });

    const data = await response.json();
    if (!response.ok || !data.success || !data.result?.id) {
      throw new Error(data.error?.message || data.messages?.[0] || "Monime payout creation failed");
    }

    const payout = data.result;
    await Transaction.updateOne(
      { _id: tx._id },
      {
        $set: {
          externalId: payout.id,
          status: payout.status || "pending",
          ...(payout.destination?.transactionReference
            ? { transactionReference: payout.destination.transactionReference }
            : {}),
        },
      }
    );

    deductedUserId = null;
    return res.status(200).json({ success: true, payout });
  } catch (error) {
    console.error("Error creating Monime payout:", error);
    if (deductedUserId && deductedAmount > 0) {
      await User.updateOne({ _id: deductedUserId }, { $inc: { balance: deductedAmount } }).catch(() => {});
      if (pendingTxId) {
        await Transaction.updateOne(
          { _id: pendingTxId },
          {
            $set: {
              status: "failed",
              refunded: true,
              failureReason: error?.message || "Monime payout failed",
            },
          }
        ).catch(() => {});
      }
    }
    return res.status(500).json({ success: false, error: error?.message || "Failed to create payout" });
  }
};

async function creditCompletedPaymentCode(paymentCode, eventId) {
  if (paymentCode.status !== "completed") return;

  const amountObj =
    paymentCode.processedPaymentData?.amount || paymentCode.amount;
  if (
    !amountObj ||
    amountObj.currency !== "SLE" ||
    !Number.isFinite(amountObj.value) ||
    amountObj.value <= 0
  ) {
    throw new Error("Invalid payment amount or currency");
  }

  const amountSLE = Math.round(amountObj.value) / 100;
  const clerkId = paymentCode.metadata?.userId;
  const mobile =
    paymentCode.metadata?.mobile || paymentCode.authorizedPhoneNumber || "";

  let tx = await Transaction.findOne({ externalId: paymentCode.id });
  if (!tx) {
    if (!clerkId) {
      throw new Error(`Payment code ${paymentCode.id} missing metadata.userId`);
    }
    const user = await User.findOne({ clerkId });
    if (!user) {
      throw new Error(`User not found for clerkId ${clerkId}`);
    }
    try {
      tx = await Transaction.create({
        userId: user._id,
        externalId: paymentCode.id,
        type: "recharge",
        amount: amountSLE,
        mobile,
        status: "pending",
        credited: false,
      });
    } catch (err) {
      if (err?.code === 11000) {
        tx = await Transaction.findOne({ externalId: paymentCode.id });
      } else {
        throw err;
      }
    }
  }

  const claimed = await Transaction.findOneAndUpdate(
    { _id: tx._id, credited: { $ne: true } },
    {
      $set: {
        status: "completed",
        credited: true,
        amount: amountSLE,
        ...(eventId ? { webhookEventId: eventId } : {}),
      },
    },
    { new: true }
  );

  if (!claimed) return; // Already credited

  await User.updateOne(
    { _id: claimed.userId },
    {
      $inc: { balance: amountSLE },
      $set: { lastpaymentId: paymentCode.id },
    }
  );
}

function verifyAndParseWebhook(req, res, secret) {
  if (!secret) {
    console.error("Monime webhook secret is not configured");
    res.status(500).json({ error: "Webhook secret not configured" });
    return null;
  }

  const rawBody = Buffer.isBuffer(req.body)
    ? req.body
    : Buffer.from(typeof req.body === "string" ? req.body : "");
  const signatureHeader = req.headers["monime-signature"];

  const check = verifyMonimeSignature(rawBody, signatureHeader, secret);
  if (!check.valid) {
    console.warn("Rejected Monime webhook:", check.reason);
    res.status(401).json({ error: check.reason });
    return null;
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    res.status(400).json({ error: "Invalid JSON payload" });
    return null;
  }

  const eventId = payload.event?.id;
  const eventName = payload.event?.name;
  const objectId = payload.object?.id || payload.data?.id;

  if (!eventName || !objectId) {
    res.status(400).json({ error: "Missing event name or object id" });
    return null;
  }

  return { payload, eventId, eventName, objectId };
}

/**
 * Dedicated handler for Payment Code (deposit) webhooks:
 * POST /api/webhooks/monime/payment-code
 */
export const handlePaymentCodeWebhook = async (req, res) => {
  const secret =
    process.env.MONIME_PAYMENT_CODE_WEBHOOK_SECRET ||
    process.env.MONIME_WEBHOOK_SECRET;
  const parsed = verifyAndParseWebhook(req, res, secret);
  if (!parsed) return;

  const { eventId, eventName, objectId } = parsed;

  try {
    switch (eventName) {
      case "payment_code.completed":
      case "payment_code.processed": {
        const paymentCode = await fetchMonimePaymentCode(objectId);
        if (paymentCode.status === "completed") {
          await creditCompletedPaymentCode(paymentCode, eventId);
        } else if (paymentCode.status === "processing") {
          await Transaction.updateOne(
            { externalId: objectId, status: { $ne: "completed" } },
            {
              $set: {
                status: "processing",
                ...(eventId ? { webhookEventId: eventId } : {}),
              },
            }
          );
        }
        break;
      }

      case "payment_code.expired":
      case "payment_code.cancelled": {
        const newStatus =
          eventName === "payment_code.expired" ? "expired" : "cancelled";
        await Transaction.updateOne(
          { externalId: objectId, status: { $ne: "completed" } },
          {
            $set: {
              status: newStatus,
              ...(eventId ? { webhookEventId: eventId } : {}),
            },
          }
        );
        break;
      }

      default:
        break;
    }

    return res.status(200).json({ received: true, event: eventName });
  } catch (error) {
    console.error(
      `Error handling Monime payment-code webhook ${eventName} (${objectId}):`,
      error
    );
    return res.status(500).json({ error: "Webhook processing failed" });
  }
};

/**
 * Dedicated handler for Payout (withdrawal) webhooks:
 * POST /api/webhooks/monime/payout
 */
export const handlePayoutWebhook = async (req, res) => {
  const secret =
    process.env.MONIME_PAYOUT_WEBHOOK_SECRET ||
    process.env.MONIME_WEBHOOK_SECRET;
  const parsed = verifyAndParseWebhook(req, res, secret);
  if (!parsed) return;

  const { payload, eventId, eventName, objectId } = parsed;

  try {
    // Fetch authoritative payout object from Monime caph.2025-08-23 API when possible
    let payoutObj = null;
    try {
      payoutObj = await fetchMonimePayout(objectId);
    } catch (fetchErr) {
      console.warn(`Could not fetch payout ${objectId} from Monime API, using webhook payload:`, fetchErr.message);
    }

    const txRef =
      payoutObj?.destination?.transactionReference ||
      payoutObj?.source?.transactionReference ||
      payload.data?.destination?.transactionReference;

    switch (eventName) {
      case "payout.completed": {
        await Transaction.updateOne(
          {
            externalId: objectId,
            type: "withdraw",
            status: { $in: ["pending", "processing"] },
          },
          {
            $set: {
              status: "completed",
              ...(txRef ? { transactionReference: txRef } : {}),
              ...(eventId ? { webhookEventId: eventId } : {}),
            },
          }
        );
        break;
      }

      case "payout.failed": {
        const failureDetail = payoutObj?.failureDetail || payload.data?.failureDetail;
        const failureReason =
          failureDetail?.message ||
          failureDetail?.code ||
          "Payout failed";
        const failedTx = await Transaction.findOneAndUpdate(
          {
            externalId: objectId,
            type: "withdraw",
            refunded: { $ne: true },
            status: { $ne: "completed" },
          },
          {
            $set: {
              status: "failed",
              refunded: true,
              failureReason,
              ...(txRef ? { transactionReference: txRef } : {}),
              ...(eventId ? { webhookEventId: eventId } : {}),
            },
          },
          { new: true }
        );
        if (failedTx) {
          await User.updateOne(
            { _id: failedTx.userId },
            { $inc: { balance: failedTx.amount } }
          );
        }
        break;
      }

      default:
        break;
    }

    return res.status(200).json({ received: true, event: eventName });
  } catch (error) {
    console.error(
      `Error handling Monime payout webhook ${eventName} (${objectId}):`,
      error
    );
    return res.status(500).json({ error: "Webhook processing failed" });
  }
};

/**
 * Combined Express handler for POST /api/webhooks/monime (backward compatible).
 * MUST be mounted with `express.raw({ type: "application/json" })` BEFORE `express.json()`.
 */
export const handleMonimeWebhook = async (req, res) => {
  const secret = process.env.MONIME_WEBHOOK_SECRET;
  if (!secret) {
    console.error("MONIME_WEBHOOK_SECRET is not configured");
    return res.status(500).json({ error: "Webhook secret not configured" });
  }

  const rawBody = Buffer.isBuffer(req.body)
    ? req.body
    : Buffer.from(typeof req.body === "string" ? req.body : "");
  const signatureHeader = req.headers["monime-signature"];

  const check = verifyMonimeSignature(rawBody, signatureHeader, secret);
  if (!check.valid) {
    console.warn("Rejected Monime webhook:", check.reason);
    return res.status(401).json({ error: check.reason });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return res.status(400).json({ error: "Invalid JSON payload" });
  }

  const eventId = payload.event?.id;
  const eventName = payload.event?.name;
  const objectId = payload.object?.id || payload.data?.id;

  if (!eventName || !objectId) {
    return res.status(400).json({ error: "Missing event name or object id" });
  }

  try {
    switch (eventName) {
      case "payment_code.completed":
      case "payment_code.processed": {
        const paymentCode = await fetchMonimePaymentCode(objectId);
        if (paymentCode.status === "completed") {
          await creditCompletedPaymentCode(paymentCode, eventId);
        } else if (paymentCode.status === "processing") {
          await Transaction.updateOne(
            { externalId: objectId, status: { $ne: "completed" } },
            { $set: { status: "processing", ...(eventId ? { webhookEventId: eventId } : {}) } }
          );
        }
        break;
      }

      case "payment_code.expired":
      case "payment_code.cancelled": {
        const newStatus =
          eventName === "payment_code.expired" ? "expired" : "cancelled";
        await Transaction.updateOne(
          { externalId: objectId, status: { $ne: "completed" } },
          { $set: { status: newStatus, ...(eventId ? { webhookEventId: eventId } : {}) } }
        );
        break;
      }

      case "payout.completed": {
        await Transaction.updateOne(
          {
            externalId: objectId,
            type: "withdraw",
            status: { $in: ["pending", "processing"] },
          },
          { $set: { status: "completed", ...(eventId ? { webhookEventId: eventId } : {}) } }
        );
        break;
      }

      case "payout.failed": {
        const failureReason =
          payload.data?.failureDetail?.message ||
          payload.data?.failureDetail?.code ||
          "Payout failed";
        const failedTx = await Transaction.findOneAndUpdate(
          {
            externalId: objectId,
            type: "withdraw",
            refunded: { $ne: true },
            status: { $ne: "completed" },
          },
          {
            $set: {
              status: "failed",
              refunded: true,
              failureReason,
              ...(eventId ? { webhookEventId: eventId } : {}),
            },
          },
          { new: true }
        );
        if (failedTx) {
          await User.updateOne(
            { _id: failedTx.userId },
            { $inc: { balance: failedTx.amount } }
          );
        }
        break;
      }

      default:
        break;
    }

    return res.status(200).json({ received: true, event: eventName });
  } catch (error) {
    console.error(`Error handling Monime webhook ${eventName} (${objectId}):`, error);
    return res.status(500).json({ error: "Webhook processing failed" });
  }
};
