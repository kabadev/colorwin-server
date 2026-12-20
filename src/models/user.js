import mongoose from "mongoose";

import { Schema, model } from "mongoose";

const UserSchema = new Schema({
  clerkId: {
    type: String,
    required: true,
    unique: true,
  },
  email: {
    type: String,
    required: true,
    unique: true,
  },
  username: {
    type: String,
  },
  photo: {
    type: String,
    required: true,
  },
  firstName: {
    type: String,
  },
  lastName: {
    type: String,
  },
  balance: {
    type: Number,
    default: 50,
  },
  lastpaymentId: {
    type: String,
  },
});

const User = mongoose.models.User || model("User", UserSchema);

export default User;
