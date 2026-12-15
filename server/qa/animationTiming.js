// One queue per QA browser. Batch adjacent captures, but run timing
// rechecks one at a time. Preserve arrival order so a
// stream of evidence screenshots can't starve an animation recheck. A failed
// operation releases its slot without failing unrelated work.
export function createAnimationTiming() {
	let tail;
	const strips = new WeakSet();
	async function schedule(measuring, work) {
		if (!tail || measuring || tail.measuring) {
			tail = { measuring, count: 0, ready: tail?.done.promise, done: Promise.withResolvers() };
		}
		const batch = tail;
		batch.count++;
		try {
			if (batch.ready) await batch.ready;
			return await work();
		} finally {
			if (--batch.count === 0) {
				if (tail === batch) tail = undefined;
				batch.done.resolve();
			}
		}
	}
	return {
		measure: work => schedule(true, work),
		// Reserve the entire click and capture sequence. Deferring one frame
		// in the middle would move it outside the transition being recorded.
		filmstrip: (page, work) => schedule(false, async () => {
			strips.add(page);
			try { return await work(); } finally { strips.delete(page); }
		}),
		capture: (page, work) => strips.has(page) ? work() : schedule(false, work),
		// Only gate the start. Do not hold a measurement up for a slow server.
		startLoad: work => schedule(false, () => ({ response: work() })).then(start => start.response)
	};
}
