import { expect, test, vi } from 'vitest';
import { PayerPool, PayerPoolError } from './payer-pool.js';

type Item = { name: string; };

function items(...names: string[]): Item[] {
	return(names.map(function(name) {
		return({ name });
	}));
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; } {
	let resolve: ((value: T) => void) | undefined;
	const promise = new Promise<T>(function(innerResolve) {
		resolve = innerResolve;
	});
	if (resolve === undefined) {
		throw(new Error('internal error: promise executor did not run'));
	}

	return({ promise, resolve });
}

/* Let pending promise callbacks run */
async function settle(): Promise<void> {
	for (let round = 0; round < 5; round++) {
		await new Promise<void>(function(resolve) {
			setImmediate(resolve);
		});
	}
}

test('payer pool: one task per item at a time, all items in use, waiters served in order', async function() {
	const pool = new PayerPool(items('a', 'b'));
	const busy = new Map<string, number>();
	let maxPerItem = 0;
	let maxBusyItems = 0;
	const started: number[] = [];
	const gates = [0, 1, 2, 3, 4].map(function() {
		return(deferred());
	});

	/* Every run gets a handler at once, so no rejection goes unobserved */
	const runs = gates.map(async function(gate, index) {
		return(await pool.run(async function(item) {
			started.push(index);
			busy.set(item.name, (busy.get(item.name) ?? 0) + 1);
			maxPerItem = Math.max(maxPerItem, ...busy.values());
			maxBusyItems = Math.max(maxBusyItems, [...busy.values()].filter(function(count) {
				return(count > 0);
			}).length);
			await gate.promise;
			busy.set(item.name, (busy.get(item.name) ?? 0) - 1);
			return(`${index}:${item.name}`);
		}));
	});
	const settled = Promise.allSettled(runs);

	try {
		await settle();
		expect(started).toEqual([0, 1]);

		/* Release in reverse order; the waiters must still start in arrival order */
		gates[1]?.resolve();
		await settle();
		expect(started).toEqual([0, 1, 2]);

		gates[0]?.resolve();
		await settle();
		expect(started).toEqual([0, 1, 2, 3]);

		gates[3]?.resolve();
		await settle();
		expect(started).toEqual([0, 1, 2, 3, 4]);
	} finally {
		for (const gate of gates) {
			gate.resolve();
		}
	}

	const results = await settled;
	expect(results.map(function(result) {
		return(result.status);
	})).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
	expect(maxPerItem).toBe(1);
	expect(maxBusyItems).toBe(2);
});

test('payer pool: results and errors pass through, and a failing task releases its item', async function() {
	const only = { name: 'only' };
	const pool = new PayerPool([only]);

	await expect(pool.run(async function(item) {
		return(`result from ${item.name}`);
	})).resolves.toBe('result from only');

	const failure = new Error('task failed');
	await expect(pool.run(async function() {
		throw(failure);
	})).rejects.toBe(failure);

	/* The single item is free again after the failure */
	await expect(pool.run(async function(item) {
		return(item);
	})).resolves.toBe(only);
	expect(pool.size).toBe(1);
});

test('payer pool: a retired item gets no further task; once the last item is retired, waiting and later tasks are rejected', async function() {
	const pool = new PayerPool(items('a', 'b'));
	const firstGate = deferred();
	const seen: string[] = [];

	/* Take "a" and retire it, while "b" stays free */
	const retiringA = pool.run(async function(item, retire) {
		await firstGate.promise;
		retire();
		return(item.name);
	});
	await settle();
	firstGate.resolve();
	expect(await retiringA).toBe('a');
	expect(pool.size).toBe(1);

	for (let round = 0; round < 3; round++) {
		await pool.run(async function(item) {
			seen.push(item.name);
		});
	}
	expect(seen).toEqual(['b', 'b', 'b']);

	/* Retire "b", the last item, from a task that fails, while another task waits */
	const lastGate = deferred();
	let waiterRan = false;
	const retiringB = pool.run(async function(_ignore_item, retire) {
		await lastGate.promise;
		retire();
		throw(new Error('publish failed'));
	});
	const waiting = pool.run(async function() {
		waiterRan = true;
	});
	const outcomes = Promise.allSettled([retiringB, waiting]);

	await settle();
	lastGate.resolve();

	await expect(retiringB).rejects.toThrow('publish failed');
	await expect(waiting).rejects.toThrow('No payer is left in the pool');
	await outcomes;
	expect(waiterRan).toBe(false);
	expect(pool.size).toBe(0);

	await expect(pool.run(async function() {
		return('never');
	})).rejects.toThrow('No payer is left in the pool');
});

test('payer pool: an empty pool, or one with the same item twice, cannot be made', function() {
	expect(function() {
		return(new PayerPool<Item>([]));
	}).toThrow('at least one item');

	const item = { name: 'twice' };
	expect(function() {
		return(new PayerPool([item, item]));
	}).toThrow('the same item twice');

	/* Equal contents in two objects are two items */
	expect(new PayerPool([{ name: 'x' }, { name: 'x' }]).size).toBe(2);
});

/* The error code of a rejection, or "fulfilled" */
async function outcomeOf(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
		return('fulfilled');
	} catch (error) {
		if (error instanceof PayerPoolError) {
			return(error.code);
		}

		return(`other: ${String(error)}`);
	}
}

/*
 * Hold an item of the pool, the one named `name`, until the returned
 * release function is called; `exclude` steers the choice
 */
async function hold(pool: PayerPool<Item>, name: string, exclude?: ReadonlySet<Item>): Promise<{ release: () => void; done: Promise<unknown>; }> {
	const gate = deferred();
	const started = deferred<string>();
	const done = pool.run(async function(item) {
		started.resolve(item.name);
		await gate.promise;
	}, exclude === undefined ? {} : { exclude });
	expect(await started.promise).toBe(name);

	return({ release: gate.resolve, done });
}

test('payer pool: a task does not get an item it excludes', async function() {
	const [a, b] = items('a', 'b');
	if (a === undefined || b === undefined) {
		throw(new Error('internal error: missing items'));
	}
	const pool = new PayerPool([a, b]);

	/* Another idle item is handed out instead */
	await expect(pool.run(async function(item) {
		return(item.name);
	}, { exclude: new Set([a]) })).resolves.toBe('b');

	/* An eligible item that is busy is waited for, while the excluded one is idle */
	const heldB = await hold(pool, 'b', new Set([a]));
	const seen: string[] = [];
	const waiting = pool.run(async function(item) {
		seen.push(item.name);
	}, { exclude: new Set([a]) });
	await settle();
	expect(seen).toEqual([]);
	heldB.release();
	await heldB.done;
	await waiting;
	expect(seen).toEqual(['b']);

	/* Every remaining item excluded: rejected at once */
	const error = await pool.run(async function() {
		return('never');
	}, { exclude: new Set([a, b]) }).catch(function(rejection: unknown) {
		return(rejection);
	});
	expect(error).toBeInstanceOf(PayerPoolError);
	expect(error).toMatchObject({ code: 'exhausted', message: 'No payer is left in the pool' });
});

test('payer pool: a released item skips a waiter that excludes it and serves the next one', async function() {
	const [a, b] = items('a', 'b');
	if (a === undefined || b === undefined) {
		throw(new Error('internal error: missing items'));
	}
	const pool = new PayerPool([a, b]);
	const heldA = await hold(pool, 'a');
	const heldB = await hold(pool, 'b');

	const seen: string[] = [];
	const first = pool.run(async function(item) {
		seen.push(`first:${item.name}`);
	}, { exclude: new Set([a]) });
	const second = pool.run(async function(item) {
		seen.push(`second:${item.name}`);
	});
	const outcomes = Promise.allSettled([first, second]);
	await settle();

	heldA.release();
	await heldA.done;
	await second;
	expect(seen).toEqual(['second:a']);

	heldB.release();
	await heldB.done;
	await first;
	expect(seen).toEqual(['second:a', 'first:b']);
	await outcomes;
});

test('payer pool: retiring the last item a waiter may get rejects that waiter only', async function() {
	const [a, b] = items('a', 'b');
	if (a === undefined || b === undefined) {
		throw(new Error('internal error: missing items'));
	}
	const pool = new PayerPool([a, b]);
	const heldB = await hold(pool, 'b', new Set([a]));

	const retireGate = deferred();
	const retiring = pool.run(async function(item, retire) {
		expect(item.name).toBe('a');
		await retireGate.promise;
		retire();
	});

	/* Both items are busy: one waiter may get only "a", the other any item */
	const onlyA = pool.run(async function() {
		return('never');
	}, { exclude: new Set([b]) });
	const any = pool.run(async function(item) {
		return(item.name);
	});
	const outcomes = Promise.all([outcomeOf(onlyA), outcomeOf(any)]);
	await settle();

	retireGate.resolve();
	await retiring;
	await settle();
	heldB.release();
	await heldB.done;

	expect(await outcomes).toEqual(['exhausted', 'fulfilled']);
	expect(await any).toBe('b');
	expect(pool.size).toBe(1);
});

test('payer pool: a full queue rejects a task that would have to wait', async function() {
	const pool = new PayerPool(items('a'));
	const held = await hold(pool, 'a');

	/* A limit of 0: never wait */
	expect(await outcomeOf(pool.run(async function() {
		return('never');
	}, { maxWaiting: 0 }))).toBe('queue-full');

	/* A limit of 1: the first waiter waits, the second is rejected */
	const waiter = pool.run(async function(item) {
		return(item.name);
	}, { maxWaiting: 1 });
	const waiterOutcome = outcomeOf(waiter);
	await settle();
	expect(await outcomeOf(pool.run(async function() {
		return('never');
	}, { maxWaiting: 1 }))).toBe('queue-full');

	held.release();
	await held.done;
	expect(await waiterOutcome).toBe('fulfilled');
	expect(await waiter).toBe('a');

	/* An idle item is handed out whatever the limit */
	await expect(pool.run(async function(item) {
		return(item.name);
	}, { maxWaiting: 0 })).resolves.toBe('a');
});

test('payer pool: a waiting task is rejected at its deadline; the item goes to the next waiter or becomes idle', async function() {
	const pool = new PayerPool(items('a'));
	let held = await hold(pool, 'a');

	const timed = pool.run(async function() {
		return('never');
	}, { deadline: performance.now() + 50 });
	const timedOutcome = outcomeOf(timed);
	const next = pool.run(async function(item) {
		return(item.name);
	});
	const nextOutcome = outcomeOf(next);

	expect(await timedOutcome).toBe('timeout');
	held.release();
	await held.done;
	expect(await nextOutcome).toBe('fulfilled');

	/* No other waiter: the item becomes idle */
	held = await hold(pool, 'a');
	const alone = outcomeOf(pool.run(async function() {
		return('never');
	}, { deadline: performance.now() + 50 }));
	expect(await alone).toBe('timeout');
	held.release();
	await held.done;
	await expect(pool.run(async function(item) {
		return(item.name);
	}, { maxWaiting: 0 })).resolves.toBe('a');
});

test('payer pool: a task whose deadline has passed gets no item, even an idle one', async function() {
	const pool = new PayerPool(items('a'));
	let ran = false;
	expect(await outcomeOf(pool.run(async function() {
		ran = true;
	}, { deadline: performance.now() - 1 }))).toBe('timeout');
	expect(ran).toBe(false);

	/* With no item it may get, the code is "exhausted", deadline or not */
	const [only] = items('only');
	if (only === undefined) {
		throw(new Error('internal error: missing item'));
	}
	const single = new PayerPool([only]);
	expect(await outcomeOf(single.run(async function() {
		return('never');
	}, { exclude: new Set([only]), deadline: performance.now() - 1 }))).toBe('exhausted');
});

test('payer pool: at a release, a waiter whose deadline passed before its timer ran is rejected and the item goes on', async function() {
	const pool = new PayerPool(items('a'));
	const held = await hold(pool, 'a');
	const start = performance.now();

	const late = pool.run(async function() {
		return('never');
	}, { deadline: start + 60_000 });
	const lateOutcome = outcomeOf(late);
	const next = pool.run(async function(item) {
		return(item.name);
	});
	await settle();

	/* The clock passes the deadline; the timer of 60 s has not run */
	const clock = vi.spyOn(performance, 'now').mockReturnValue(start + 120_000);
	try {
		held.release();
		await held.done;
		expect(await lateOutcome).toBe('timeout');
		expect(await next).toBe('a');
	} finally {
		clock.mockRestore();
	}
});

test('payer pool: the timer of a waiter is cleared when it gets its item', async function() {
	const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
	const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
	try {
		const pool = new PayerPool(items('a'));
		const held = await hold(pool, 'a');

		const ran: string[] = [];
		const callsBefore = setTimeoutSpy.mock.calls.length;
		const waiter = pool.run(async function(item) {
			ran.push(item.name);
			return(item.name);
		}, { deadline: performance.now() + 60_000 });
		await settle();

		/* The one timer the pool set for this waiter */
		const timerCalls = setTimeoutSpy.mock.results.slice(callsBefore).filter(function(_ignore_result, index) {
			const delay = setTimeoutSpy.mock.calls[callsBefore + index]?.[1];
			return(typeof delay === 'number' && delay > 50_000);
		});
		expect(timerCalls).toHaveLength(1);
		const handle: unknown = timerCalls[0]?.value;

		held.release();
		await held.done;
		await expect(waiter).resolves.toBe('a');
		expect(ran).toEqual(['a']);
		expect(clearTimeoutSpy.mock.calls.some(function(call) {
			return(call[0] === handle);
		})).toBe(true);
	} finally {
		setTimeoutSpy.mockRestore();
		clearTimeoutSpy.mockRestore();
	}
});
