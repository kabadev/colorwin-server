import express, { response } from "express";
import mongoose from "mongoose";
import cors from "cors";
import dotenv from "dotenv";
import cookieParser from "cookie-parser";
import cron from "node-cron";
import "dotenv/config";
import { createNewGame } from "./controllers/gameController.js";
import {
  createMonimePayout,
  handleMonimeWebhook,
  handlePaymentCodeWebhook,
  handlePayoutWebhook,
} from "./controllers/monimeController.js";
// import {
//   clerkClient,
//   ClerkExpressRequireAuth,
//   RequireAuthProp,
//   StrictAuthProp,
// } from "@clerk/clerk-sdk-node";

// import { createNewGame } from "controllers/gameController.js";

// routes

const app = express();
// dotenv.config();

mongoose
  .connect(process.env.MONGO_URL)
  .then(() => console.log("MongoDb connected"))
  .catch((error) => console.log(error));

// app.use(
//   cors({
//     origin: [process.env.ClIENT_URL, "http://localhost:3000"],
//   })
// );
//midddlewares
// app.get(
//   "/protected-route",
//   ClerkExpressRequireAuth({}),
//   (req: RequireAuthProp<Request>, res) => {
//     res.json(req.auth);
//   }
// );

// Monime webhooks MUST receive raw bytes for HMAC-SHA256 signature verification
app.post(
  "/api/webhooks/monime/payment-code",
  express.raw({ type: "application/json" }),
  handlePaymentCodeWebhook
);
app.post(
  "/api/webhooks/monime/payout",
  express.raw({ type: "application/json" }),
  handlePayoutWebhook
);
app.post(
  "/api/webhooks/monime",
  express.raw({ type: "application/json" }),
  handleMonimeWebhook
);

app.use(express.json());

app.post("/api/payouts", createMonimePayout);
// app.use(cookieParser());

// app.use(() => {
//   response.status(401).send("Unauthenticated!");
// });

cron.schedule("*/3 * * * *", () => {
  createNewGame();
});

app.get("/", (request, response) => {
  response.json("Hello World!");
});

app.get("/health", (request, response) => {
  response.status(200).json({ ok: true });
});

const PORT = process.env.PORT || 8000;
app.listen(PORT, "0.0.0.0", () => {
  console.log("Server listening on port " + PORT);
});
