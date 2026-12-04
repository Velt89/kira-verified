// Vercel serverless entry: the same Hono app as src/server.js.
// State (receipts/audit) is in-memory per instance — fine for the sprint
// demo; on-chain settlement + anchors are the durable record.
import { handle } from "hono/vercel";
import { app } from "../src/server.js";

export default handle(app);
