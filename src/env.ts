import dotenv from "dotenv";
import { bool, cleanEnv, num, str } from "envalid";

dotenv.config();

const env = cleanEnv(process.env, {
  HOST: str({ default: "0.0.0.0" }),
  PORT: num({ default: 3000 }),
  DATA_DIR: str({ default: "data" }),
  PUBLIC_BASE_URL: str({ default: "" }),
  TRUST_PROXY: bool({ default: false }),
  EXTERNAL_HLS_ALLOWED_HOSTS: str({ default: "" }),
  THUMBNAIL_INTERVAL_SEC: num({ default: 10 }),
  THUMBNAIL_WIDTH: num({ default: 160 }),
  THUMBNAIL_HEIGHT: num({ default: 90 }),
});

export default env;
