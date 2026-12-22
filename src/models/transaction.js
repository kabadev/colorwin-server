import mongoose from "mongoose";

const transactionSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    externalId: {
      type: String,
      unique: true,
      sparse: true,
    },
    type: {
      type: String,
      enum: ["recharge", "withdraw"],
      required: true,
    },
    mobile: { type: String, default: "" },
    provider: { type: String },
    amount: {
      type: Number,
      required: true,
      min: 0,
    },
    fee: {
      type: Number,
      default: 0,
      min: 0,
    },
    netAmount: {
      type: Number,
      min: 0,
    },
    status: {
      type: String,
      enum: [
        "awaiting_approval",
        "pending",
        "processing",
        "completed",
        "failed",
        "rejected",
        "expired",
        "cancelled",
      ],
      default: "completed",
    },
    credited: {
      type: Boolean,
      default: false,
    },
    refunded: {
      type: Boolean,
      default: false,
    },
    failureReason: {
      type: String,
    },
    transactionReference: {
      type: String,
    },
    webhookEventId: {
      type: String,
    },
  },
  {
    timestamps: true,
  }
);

const Transaction =
  mongoose.models.transaction ||
  mongoose.model("transaction", transactionSchema);
export default Transaction;
