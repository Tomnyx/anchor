export type PayerPoolErrorCode = 'exhausted' | 'queue-full' | 'timeout';

/**
 * Why a task was not given an item: no item is left that the task may
 * get (`exhausted`), too many tasks are already waiting (`queue-full`),
 * or its deadline passed before an item was free (`timeout`)
 */
export class PayerPoolError extends Error {
	readonly code: PayerPoolErrorCode;

	constructor(code: PayerPoolErrorCode, message: string) {
		super(message);
		this.name = 'PayerPoolError';
		this.code = code;
	}
}

export interface PayerPoolRunOptions<T> {
	/**
	 * Items this task must not get. The set is read each time it is
	 * checked, so the caller may add to it between runs.
	 */
	exclude?: ReadonlySet<T>;

	/**
	 * Most tasks that may already be waiting when this one has to wait
	 */
	maxWaiting?: number;

	/**
	 * `performance.now()` value from which this task is no longer given
	 * an item
	 */
	deadline?: number;
}

interface Waiter<T> {
	exclude: ReadonlySet<T> | undefined;
	deadline: number | undefined;
	resolve: (item: T) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * A fixed set of items, each used by one task at a time.
 *
 * Tasks wait in arrival order for a free item they may get. A task may
 * retire its item, which takes it out of the pool for good. A task that
 * has no item left that it may get is rejected.
 */
export class PayerPool<T extends object> {
	readonly #items: readonly T[];
	readonly #retired = new Set<T>();
	readonly #idle: T[];
	readonly #waiters: Waiter<T>[] = [];

	constructor(items: T[]) {
		if (items.length === 0) {
			throw(new Error('A payer pool needs at least one item'));
		}

		if (new Set(items).size !== items.length) {
			throw(new Error('A payer pool cannot hold the same item twice'));
		}

		this.#items = [...items];
		this.#idle = [...items];
	}

	/**
	 * The number of items that have not been retired
	 */
	get size(): number {
		return(this.#items.length - this.#retired.size);
	}

	#exhaustedError(): PayerPoolError {
		return(new PayerPoolError('exhausted', 'No payer is left in the pool'));
	}

	#timeoutError(): PayerPoolError {
		return(new PayerPoolError('timeout', 'The deadline passed before a payer was free'));
	}

	#isEligible(item: T, exclude: ReadonlySet<T> | undefined): boolean {
		return(!this.#retired.has(item) && exclude?.has(item) !== true);
	}

	#hasEligible(exclude: ReadonlySet<T> | undefined): boolean {
		return(this.#items.some((item) => {
			return(this.#isEligible(item, exclude));
		}));
	}

	/**
	 * Take a waiter out of the queue. It can never receive an item after
	 * this.
	 */
	#removeWaiter(waiter: Waiter<T>): void {
		const index = this.#waiters.indexOf(waiter);
		if (index >= 0) {
			this.#waiters.splice(index, 1);
		}

		if (waiter.timer !== undefined) {
			clearTimeout(waiter.timer);
			waiter.timer = undefined;
		}
	}

	async #acquire(options: PayerPoolRunOptions<T>): Promise<T> {
		const { exclude, maxWaiting, deadline } = options;

		if (!this.#hasEligible(exclude)) {
			throw(this.#exhaustedError());
		}

		if (deadline !== undefined && performance.now() >= deadline) {
			throw(this.#timeoutError());
		}

		const index = this.#idle.findIndex((item) => {
			return(this.#isEligible(item, exclude));
		});
		const idle = index >= 0 ? this.#idle.splice(index, 1)[0] : undefined;
		if (idle !== undefined) {
			return(idle);
		}

		if (maxWaiting !== undefined && this.#waiters.length >= maxWaiting) {
			throw(new PayerPoolError('queue-full', 'Too many requests are waiting for a payer'));
		}

		return(await new Promise<T>((resolve, reject) => {
			const waiter: Waiter<T> = { exclude, deadline, resolve, reject, timer: undefined };
			this.#waiters.push(waiter);

			if (deadline !== undefined) {
				waiter.timer = setTimeout(() => {
					waiter.timer = undefined;
					this.#removeWaiter(waiter);
					reject(this.#timeoutError());
				}, Math.max(0, deadline - performance.now()));
			}
		}));
	}

	#release(item: T): void {
		const now = performance.now();
		for (const waiter of [...this.#waiters]) {
			/* Its timer may not have run yet */
			if (waiter.deadline !== undefined && now >= waiter.deadline) {
				this.#removeWaiter(waiter);
				waiter.reject(this.#timeoutError());
				continue;
			}

			if (this.#isEligible(item, waiter.exclude)) {
				this.#removeWaiter(waiter);
				waiter.resolve(item);
				return;
			}
		}

		this.#idle.push(item);
	}

	#retire(item: T): void {
		this.#retired.add(item);

		for (const waiter of [...this.#waiters]) {
			if (!this.#hasEligible(waiter.exclude)) {
				this.#removeWaiter(waiter);
				waiter.reject(this.#exhaustedError());
			}
		}
	}

	/**
	 * Run `task` with a free item it may get. The item is given back when
	 * the task ends, unless the task called `retire`.
	 *
	 * Rejects with a {@link PayerPoolError} when no item is given: in this
	 * order, `exhausted` when no item is left that the task may get,
	 * `timeout` when its deadline has passed, `queue-full` when it would
	 * have to wait and `maxWaiting` tasks are already waiting. A waiting
	 * task is rejected with `timeout` at its deadline, and with
	 * `exhausted` when the last item it may get is retired.
	 */
	async run<R>(task: (item: T, retire: () => void) => Promise<R>, options: PayerPoolRunOptions<T> = {}): Promise<R> {
		const item = await this.#acquire(options);
		let retired = false;
		try {
			return(await task(item, function() {
				retired = true;
			}));
		} finally {
			if (retired) {
				this.#retire(item);
			} else {
				this.#release(item);
			}
		}
	}
}
