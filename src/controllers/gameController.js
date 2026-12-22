import crypto from "crypto";
import Game from "../models/game.js";
import Bet from "../models/bet.js";
import User from "../models/user.js";
import Reserve from "../models/Reserve.js";

export const createNewGame = async () => {
  try {
    // Guard against duplicate overlapping cron runs (e.g. rolling deploys / multi-replica)
    const latestExisting = await Game.findOne().sort({ createdAt: -1 }).lean();
    if (
      latestExisting?.endTime &&
      new Date(latestExisting.endTime).getTime() - Date.now() > 15_000
    ) {
      console.log(
        `Skipping duplicate round creation; current round ${latestExisting.period} is still active.`,
      );
      return;
    }

    console.log("Creating a new game...");

    const startTime = new Date();
    const endTime = new Date(startTime.getTime() + 3 * 60000); // 3 minutes from startTime

    // Generate cryptographically secure random unit (0-9) and determine the color
    const colors = {
      odd: "red",
      even: "green",
      0: "green,violet",
      5: "red,violet",
    };
    const unit = crypto.randomInt(0, 10);
    const color =
      unit === 0
        ? colors[0]
        : unit === 5
          ? colors[5]
          : unit % 2 === 0
            ? colors.even
            : colors.odd;

    const now = new Date();
    const year = now.getUTCFullYear();
    const month = String(now.getUTCMonth() + 1).padStart(2, "0");
    const day = String(now.getUTCDate()).padStart(2, "0");
    const dateStr = `${year}${month}${day}`;

    const gamesCount = await Game.countDocuments();
    const nextCount = gamesCount + 1;
    const paddedCount = String(nextCount).padStart(2, "0");
    const period = `${dateStr}${paddedCount}`;
    const random3Digit = crypto.randomInt(100, 1000);
    const sn = `${random3Digit}${unit}`;

    // Create a new game
    const game = new Game({
      startTime,
      endTime,
      date: now,
      period,
      sn,
      color,
      unit,
    });
    const saveGame = await game.save();
    console.log(
      `New game created with Period: ${saveGame.period}, CreatedAt: ${saveGame.createdAt}`,
    );

    // Process the previous game's unsettled bets
    const lastGame = await Game.findOne().sort({ createdAt: -1 }).skip(1);
    if (lastGame) {
      console.log(`Processing results for Game SN: ${lastGame.sn}`);

      const bets = await Bet.find({
        gameId: lastGame._id,
        isSelectable: false,
      });

      let reserve = await Reserve.findOne();
      if (!reserve) {
        reserve = new Reserve({ balance: 10000, type: "system-reserve" });
        await reserve.save();
      }

      for (const bet of bets) {
        const selectedLower = bet.selected ? bet.selected.toLowerCase() : "";
        let multiplier = 0;
        let isWin = false;

        if (bet.isColor) {
          if (selectedLower === "violet") {
            multiplier = 4.5;
            if ([0, 5].includes(lastGame.unit)) {
              isWin = true;
            }
          } else if (selectedLower === "red") {
            if ([1, 3, 7, 9].includes(lastGame.unit)) {
              isWin = true;
              multiplier = 2;
            } else if (lastGame.unit === 5) {
              isWin = true;
              multiplier = 1.5;
            }
          } else if (selectedLower === "green") {
            if ([2, 4, 6, 8].includes(lastGame.unit)) {
              isWin = true;
              multiplier = 2;
            } else if (lastGame.unit === 0) {
              isWin = true;
              multiplier = 1.5;
            }
          }
        } else {
          multiplier = 10;
          if (parseInt(bet.selected, 10) === lastGame.unit) {
            isWin = true;
          }
        }

        const potentialPayout = isWin
          ? Math.round(multiplier * bet.amount * 100) / 100
          : 0;

        // Atomically claim this unsettled bet so it can NEVER be settled twice
        const claimedBet = await Bet.findOneAndUpdate(
          { _id: bet._id, isSelectable: false },
          {
            $set: {
              resultColor: lastGame.color,
              resultUnit: lastGame.unit,
              isSelectable: true,
              isWin,
              payoutAmount: potentialPayout,
            },
          },
          { returnDocument: "after" },
        );

        if (!claimedBet) continue;

        // Use atomic $inc updates so concurrent deposits/withdrawals/bets are never overwritten
        if (isWin) {
          await User.updateOne(
            { clerkId: bet.userId },
            { $inc: { balance: potentialPayout } },
          );
          await Reserve.updateOne(
            { _id: reserve._id },
            { $inc: { balance: -potentialPayout } },
          );
        } else {
          await Reserve.updateOne(
            { _id: reserve._id },
            { $inc: { balance: bet.amount } },
          );
        }
      }
    } else {
      console.log("No previous game found to process bets.");
    }
  } catch (error) {
    console.error("Error creating or processing game:", error);
  }
};
