import { db, usersTable, assignmentsTable, trackAssignmentsTable } from "@workspace/db";
import { eq, and, inArray } from "drizzle-orm";
import { syncPlanningCenterModuleAssignment } from "./planningCenter";
import { logger } from "./logger";

/**
 * Track subscriptions: anyone with a row in track_assignments for a track is
 * "subscribed" to it. When a module is created in (or moved into) a track,
 * every subscriber gets a normal module assignment for it, so progress,
 * dashboards, reports and Planning Center sync all keep working unchanged.
 *
 * Returns the number of new assignments created. Planning Center sync runs in
 * the background (paced) so the admin's save isn't held up by it.
 */
export async function assignModuleToTrackSubscribers(
  moduleId: number,
  trackId: number,
  assignedBy: string,
): Promise<number> {
  const subscribers = await db
    .select({ userId: trackAssignmentsTable.userId })
    .from(trackAssignmentsTable)
    .where(eq(trackAssignmentsTable.trackId, trackId));
  const subscriberIds = [...new Set(subscribers.map((row) => row.userId))];
  if (subscriberIds.length === 0) return 0;

  const existing = await db
    .select({ userId: assignmentsTable.userId })
    .from(assignmentsTable)
    .where(and(eq(assignmentsTable.moduleId, moduleId), inArray(assignmentsTable.userId, subscriberIds)));
  const alreadyAssigned = new Set(existing.map((row) => row.userId));
  const toAssign = subscriberIds.filter((userId) => !alreadyAssigned.has(userId));
  if (toAssign.length === 0) return 0;

  const inserted = await db
    .insert(assignmentsTable)
    .values(toAssign.map((userId) => ({ userId, moduleId, assignedBy, dueDate: null })))
    .returning();

  // Background Planning Center sync, spaced out to stay under PCO rate limits.
  void (async () => {
    const users = await db.select().from(usersTable).where(inArray(usersTable.id, toAssign));
    const userById = new Map(users.map((user) => [user.id, user]));
    for (const [index, assignment] of inserted.entries()) {
      const user = userById.get(assignment.userId);
      if (!user) continue;
      if (index > 0) await new Promise((resolve) => setTimeout(resolve, 200));
      try {
        await syncPlanningCenterModuleAssignment(user, moduleId, assignment.assignedAt);
      } catch (err) {
        logger.warn({ err, moduleId, userId: user.id }, "Track subscription PCO sync failed");
      }
    }
  })().catch((err) => logger.error({ err, moduleId, trackId }, "Track subscription PCO sync crashed"));

  return inserted.length;
}
