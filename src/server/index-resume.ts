/**
 * Server start: collect the embedding batches a restart left pending. The
 * index is built on first use, so without this a finished batch waits until
 * someone searches, sends a message or imports. Users with nothing pending
 * are not touched. Nobody is signed in here, so the scope is a non-admin one:
 * collecting is already paid for, and new spend stays under the cap.
 */
import { LOCAL_TENANT, runAsTenant } from "../core/tenant-context.ts";
import { tenantIds } from "./admin-policy.ts";
import { docIndex } from "./doc-index.ts";
import { stores } from "./stores.ts";

export function resumeDocIndexes(): void {
	if (process.env.NEXT_PHASE === "phase-production-build") return;
	for (const id of tenantIds()) {
		runAsTenant(id === LOCAL_TENANT.id ? LOCAL_TENANT : { id, name: id, isAdmin: false }, () => {
			if (stores.documentStore.readPendingBatches().length > 0) void docIndex.tick();
		});
	}
}
