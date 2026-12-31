import { Router, type IRouter } from "express";
import { HealthCheckResponse } from "@workspace/api-zod";

const router: IRouter = Router();

router.get("/healthz", (_req, res) => {
  const data = HealthCheckResponse.parse({ status: "ok" });
  // Where Cloudflare placed this container (should be Eastern North America,
  // next to the database -- see wrangler.toml).
  res.json({ ...data, region: process.env.CLOUDFLARE_REGION ?? null });
});

export default router;
