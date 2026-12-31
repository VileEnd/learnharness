import { nextUnitNow, withTenant } from "@/src/server";

/**
 * The next practice unit (GET /api/learner/next-unit) - thin transport: what the
 * home page's Continue button starts or reopens, derived at read time from the
 * modules, the graph and the chat records. A pure read; nothing is stored.
 */

export const dynamic = "force-dynamic";

export const GET = withTenant(async () => {
	return Response.json(nextUnitNow());
});
