/**
 * A fixed set of items, each used by one task at a time.
 *
 * Tasks wait in arrival order for a free item. A task may retire its item,
 * which takes it out of the pool for good; once every item is retired,
 * waiting and later tasks are rejected.
 */
export class PayerPool<T extends object> {
	readonly #idle: T[];
	readonly #waiters: { resolve: (item: T) => void; reject: (error: Error) => void; }[] = [];
	#remaining: number;

	constructor(items: T[]) {
		if (items.length === 0) {
			throw(new Error('A payer pool needs at least one item'));
		}

		if (new Set(items).size !== items.length) {
			throw(new Error('A payer pool cannot hold the same item twice'));
		}

		this.#idle = [...items];
		this.#remaining = items.length;
	}

	/**
	 * The number of items that have not been retired
	 */
	get size(): number {
		return(this.#remaining);
	}

	#exhaustedError(): Error {
		return(new Error('No payer is left in the pool'));
	}

	async #acquire(): Promise<T> {
		if (this.#remaining === 0) {
			throw(this.#exhaustedError());
		}

		const item = this.#idle.shift();
		if (item !== undefined) {
			return(item);
		}

		return(await new Promise<T>((resolve, reject) => {
			this.#waiters.push({ resolve, reject });
		}));
	}

	#release(item: T): void {
		const waiter = this.#waiters.shift();
		if (waiter !== undefined) {
			waiter.resolve(item);
			return;
		}

		this.#idle.push(item);
	}

	#retire(): void {
		this.#remaining--;
		if (this.#remaining > 0) {
			return;
		}

		for (const waiter of this.#waiters.splice(0)) {
			waiter.reject(this.#exhaustedError());
		}
	}

	/**
	 * Run `task` with a free item. The item is given back when the task
	 * ends, unless the task called `retire`.
	 */
	async run<R>(task: (item: T, retire: () => void) => Promise<R>): Promise<R> {
		const item = await this.#acquire();
		let retired = false;
		try {
			return(await task(item, function() {
				retired = true;
			}));
		} finally {
			if (retired) {
				this.#retire();
			} else {
				this.#release(item);
			}
		}
	}
}
