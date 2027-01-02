export type LiveProcess = {
	readonly owner: symbol;
	readonly sessionId: string | undefined;
	/** The CLI is still running; false for one kept only to hand over its stored failure. */
	readonly running: boolean;
	toolCallIds: string[];
	kill(): void;
};

// Tools usually call back within seconds, but a question tool holds its call until the learner
// answers. Past this, the process is killed and the answer starts a fresh one with a full replay.
// It stays under MCP_TOOL_TIMEOUT so the process is killed before the CLI gives up on its own.
export const LIVE_PROCESS_IDLE_TIMEOUT_MS = 10 * 60_000;

/** Test seam (runner.ts's pdfModelOverride idiom). */
export const liveProcessIdleTimeoutMs = { current: LIVE_PROCESS_IDLE_TIMEOUT_MS };

/** A process held this long waits for the learner, not for a tool that is running (tools take seconds). */
export const WAITING_AFTER_MS = 5_000;
export const waitingAfterMs = { current: WAITING_AFTER_MS };

// Each live process mapped to the timer that kills it if pi never calls back, oldest first.
const liveProcesses = new Map<LiveProcess, { timer: NodeJS.Timeout; since: number }>();

export function addLiveProcess(process: LiveProcess): void {
	removeLiveProcess(process);
	const timer = setTimeout(() => {
		removeLiveProcess(process);
		process.kill();
	}, liveProcessIdleTimeoutMs.current);

	timer.unref();

	liveProcesses.set(process, { timer, since: Date.now() });
}

/** Kills the process that has waited longest for the learner, so another chat can have its runner slot; its own
 *  answer later starts a fresh one with a full replay, as after the idle timeout. False when none is waiting. */
export function freeWaitingSlot(): boolean {
	for (const [process, { since }] of liveProcesses) {
		if (!process.running || Date.now() - since < waitingAfterMs.current) continue;
		removeLiveProcess(process);
		process.kill();
		return true;
	}
	return false;
}

function hasSameIds(ids: string[], otherIds: string[]): boolean {
	return ids.length === otherIds.length && new Set(otherIds).size === otherIds.length && ids.every((id) => otherIds.includes(id));
}

export function getLiveProcess(toolCallIds: string[], owner: symbol, sessionId: string | undefined): LiveProcess | null {
	if (!sessionId || toolCallIds.length === 0) return null;

	for (const process of liveProcesses.keys()) {
		if (process.owner === owner && process.sessionId === sessionId && hasSameIds(process.toolCallIds, toolCallIds)) return process;
	}

	return null;
}

export function removeLiveProcess(process: LiveProcess): void {
	clearTimeout(liveProcesses.get(process)?.timer);
	liveProcesses.delete(process);
}

/** Kills the processes a finished conversation still holds: a run that ends on
 *  a tool call (a submit) would otherwise keep its runner slot until the idle
 *  timeout. */
export function killLiveSession(sessionId: string): void {
	for (const process of [...liveProcesses.keys()]) {
		if (process.sessionId !== sessionId) continue;
		removeLiveProcess(process);
		process.kill();
	}
}

/** Kills every held process, freeing its runner slot: the provider was de-registered. */
export function killAllLiveProcesses(): void {
	for (const process of [...liveProcesses.keys()]) {
		removeLiveProcess(process);
		process.kill();
	}
}
