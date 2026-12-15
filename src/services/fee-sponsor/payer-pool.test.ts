import { expect, test } from 'vitest';
import { PayerPool } from './payer-pool.js';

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

test('payer pool: a retired item gets no further task', async function() {
	const pool = new PayerPool(items('a', 'b'));
	const firstGate = deferred();
	const seen: string[] = [];

	/* Take "a" and retire it, while "b" stays free */
	const retiring = pool.run(async function(item, retire) {
		await firstGate.promise;
		retire();
		return(item.name);
	});
	await settle();
	firstGate.resolve();
	expect(await retiring).toBe('a');
	expect(pool.size).toBe(1);

	for (let round = 0; round < 3; round++) {
		await pool.run(async function(item) {
			seen.push(item.name);
		});
	}

	expect(seen).toEqual(['b', 'b', 'b']);
});

test('payer pool: once the last item is retired, waiting and later tasks are rejected', async function() {
	const pool = new PayerPool(items('only'));
	const gate = deferred();
	let waiterRan = false;

	const retiring = pool.run(async function(_ignore_item, retire) {
		await gate.promise;
		retire();
		throw(new Error('publish failed'));
	});

	const waiting = pool.run(async function() {
		waiterRan = true;
	});
	const outcomes = Promise.allSettled([retiring, waiting]);

	await settle();
	gate.resolve();

	await expect(retiring).rejects.toThrow('publish failed');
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
