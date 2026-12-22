import dotenv from "dotenv";

// ✅ Load correct .env file based on NODE_ENV
const envFile =
  process.env.NODE_ENV === "production"
    ? ".env.production"
    : ".env.development";
dotenv.config();
dotenv.config({ path: envFile, override: true });
