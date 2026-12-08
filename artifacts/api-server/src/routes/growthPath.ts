// Growth track status API (2026-12-08, Andrew). See lib/growthPath.ts.
//
//   GET /api/growth-path/me         the signed-in person's checklist
//   GET /api/growth-path/settings   (admin) steps, order, text, links + which have data
//   PUT /api/growth-path/settings   (admin) save them
import { Router, type IRouter, type Request, type Response } from "express";
import { getAuth } from "../middlewares/auth";
import { getDbUser, requireAdmin, requireAuth } from "../middlewares/requireAuth";
import { readEngagementSettings, resolveFieldKeys } from "../lib/engagement";
import {
  computeGrowthStatus,
  loadPersonGrowthFacts,
  normalizeGrowthSettings,
  readGrowthSettings,
  resolveBaptizedField,
  stepSources,
  writeGrowthSettings,
} from "../lib/growthPath";
import { syncedFields } from "../lib/reportPeople";

const router: IRouter = Router();

function sendError(req: Request, res: Response, error: unknown, fallback: string) {
  req.log.error({ err: error }, fallback);
  res.status(500).json({ error: fallback });
}

const today = () => new Date().toISOString().slice(0, 10);

async function loadConfig() {
  const [settings, engagement, synced] = await Promise.all([readGrowthSettings(), readEngagementSettings(), syncedFields()]);
  const keys = resolveFieldKeys(engagement.fields, synced);
  const baptizedKey = resolveBaptizedField(settings.baptizedField, synced);
  const sources = stepSources(keys, baptizedKey, engagement.dashboard.items);
  return { settings, engagement, synced, keys, baptizedKey, sources };
}

router.get("/me", requireAuth, async (req, res) => {
  try {
    const auth = getAuth(req);
    const user = await getDbUser(auth!.userId!);
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }
    const { settings, engagement, keys, baptizedKey, sources } = await loadConfig();
    if (!settings.showOnDashboard) {
      res.json({ visible: false });
      return;
    }
    if (!user.planningCenterPersonId) {
      res.json({ visible: true, linked: false });
      return;
    }
    const asOf = today();
    const person = await loadPersonGrowthFacts(user.planningCenterPersonId, engagement.dashboard.items, settings.transformWeeks, asOf);
    const status = computeGrowthStatus(settings, sources, keys, baptizedKey, person.facts, asOf, engagement.servingWindowDays);
    res.json({
      visible: true,
      linked: true,
      profileFound: person.found,
      updatedAt: person.syncedAt,
      profileUrl: settings.profileUrl || null,
      ...status,
    });
  } catch (error) {
    sendError(req, res, error, "Failed to load your growth track");
  }
});

router.get("/settings", requireAdmin, async (req, res) => {
  try {
    const { settings, synced, keys, baptizedKey, sources } = await loadConfig();
    res.json({ settings, sources, syncedFields: synced, resolved: { ...keys, baptized: baptizedKey } });
  } catch (error) {
    sendError(req, res, error, "Failed to load growth track settings");
  }
});

router.put("/settings", requireAdmin, async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const current = await readGrowthSettings();
    const next = normalizeGrowthSettings({ ...current, ...body });
    if (!next.steps.some((step) => step.enabled)) {
      res.status(400).json({ error: "Keep at least one step turned on." });
      return;
    }
    await writeGrowthSettings(next);
    req.log.info({ actorId: res.locals.dbUser.id }, "Growth track settings saved");
    res.json({ settings: next });
  } catch (error) {
    sendError(req, res, error, "Failed to save growth track settings");
  }
});

export default router;
