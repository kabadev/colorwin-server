import mongoose from "mongoose";

const betSchema = new mongoose.Schema({
  userId: { type: String, required: true },
  gameId: { type: mongoose.Schema.Types.ObjectId, ref: "game", required: true },
  isColor: {
    type: Boolean,
    default: false,
  },
  selected: { type: String, required: true },
  amount: {
    type: Number,
  },
  initAmount: {
    type: Number,
  },
  fee: {
    type: Number,
  },
  isWin: {
    type: Boolean,
    default: false,
  },
  payoutAmount: {
    type: Number,
    default: 0,
  },
  resultColor: {
    type: String,
  },
  resultUnit: {
    type: Number,
  },
  isSelectable: {
    type: Boolean,
    default: false,
  },
});

betSchema.index({ gameId: 1, userId: 1 }, { unique: true });

const Bet = mongoose.models.bet || mongoose.model("bet", betSchema);
export default Bet;
