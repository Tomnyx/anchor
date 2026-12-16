import { expect, test, vi } from 'vitest';
import * as http from 'node:http';
import type { TokenAddress } from '@keetanetwork/keetanet-client/lib/account.js';
import { FeeSponsor, KeetaNet } from '../../client/index.js';
import { createNodeAndClient, setResolverInfo } from '../../lib/utils/tests/node.js';
import { KeetaAnchorCertificateRequiredError } from '../../lib/error.js';
import Resolver from '../../lib/resolver.js';
import type { ServiceMetadata } from '../../lib/resolver.ts';
import type { KeetaAnchorFeeSponsorServerConfig } from './server.js';
import { KeetaNetFeeSponsorAnchorHTTPServer } from './server.js';
import type { KeetaFeeSponsorAnchorSponsorOptions } from './client.js';
import { KeetaFeeSponsorAnchorOutcomeUnknownError } from './client.js';
import { Errors } from './common.js';

type Account = ReturnType<typeof KeetaNet.lib.Account.fromSeed>;
type Block = InstanceType<typeof KeetaNet.lib.Block>;
type UserClient = InstanceType<typeof KeetaNet.UserClient>;
type FeeSponsorEntry = NonNullable<ServiceMetadata['services']['feeSponsor']>[string];

const AMOUNT = 10n;

function newAccount(): Account {
	return(KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0));
}

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; };

function deferred<T = void>(): Deferred<T> {
	let resolve: ((value: T) => void) | undefined;
	const promise = new Promise<T>(function(innerResolve) {
		resolve = innerResolve;
	});
	if (resolve === undefined) {
		throw(new Error('internal error: promise executor did not run'));
	}

	return({ promise, resolve });
}

async function makeEnv() {
	const first = newAccount();
	const env = await createNodeAndClient(first);
	const network = env.userClient.network;
	const networkAlias = env.userClient.config.networkAlias;
	const base = env.userClient.baseToken;

	function clientFor(account: Account): UserClient {
		return(new KeetaNet.UserClient({
			client: env.client,
			network,
			networkAlias,
			signer: account,
			usePublishAid: false
		}));
	}

	async function newFunded(funds = 1000n): Promise<Account> {
		const account = newAccount();
		await env.give(account, funds);
		return(account);
	}

	async function newUser(): Promise<{ account: Account; userClient: UserClient; }> {
		const account = await newFunded();
		return({ account, userClient: clientFor(account) });
	}

	async function balance(account: Account): Promise<bigint> {
		return(await env.client.getBalance(account, base));
	}

	async function ledgerState(accounts: Account[]): Promise<{ account: string; balance: bigint; head: string | null; }[]> {
		return(await Promise.all(accounts.map(async function(account) {
			const head = await env.client.getHeadBlock(account);
			return({
				account: account.publicKeyString.get(),
				balance: await balance(account),
				head: head === null ? null : head.hash.toString()
			});
		})));
	}

	async function sendBlocks(userClient: UserClient, to: Account, amount: bigint = AMOUNT): Promise<Block[]> {
		const builder = userClient.initBuilder();
		builder.send(to, amount, base);
		return((await builder.computeBlocks()).blocks);
	}

	function serverConfig(payers: Account[], options: { isSponsored?: () => Promise<boolean>; budget?: bigint; url?: string; metadataSigner?: Account; } = {}): KeetaAnchorFeeSponsorServerConfig {
		const config: KeetaAnchorFeeSponsorServerConfig = {
			client: { client: env.client, network, networkAlias },
			feeSponsor: {
				payers,
				feeTokenBudgets: new Map([[base, options.budget ?? 5n]]),
				isSponsored: options.isSponsored ?? async function() {
					return(true);
				}
			}
		};
		if (options.url !== undefined) {
			config.url = options.url;
		}
		if (options.metadataSigner !== undefined) {
			config.metadataSigner = options.metadataSigner;
		}

		return(config);
	}

	/* An account whose metadata lists the given fee sponsors */
	async function publishRoot(entries: { [id: string]: FeeSponsorEntry; }): Promise<Account> {
		const root = await newFunded();
		await setResolverInfo(root, env.userClient, {
			version: 1,
			currencyMap: {},
			services: { feeSponsor: entries }
		});
		return(root);
	}

	return({ env, network, networkAlias, base, clientFor, newFunded, newUser, balance, ledgerState, sendBlocks, serverConfig, publishRoot });
}

function stubEntry(url: string, type: 'required' | 'optional' = 'required'): FeeSponsorEntry {
	return({
		operations: {
			sponsor: {
				url: url,
				options: { authentication: { method: 'keeta-account', type }}
			}
		}
	});
}

/**
 * A plain HTTP server for answers a real sponsor would not give
 */
async function startStub(handle: (body: string, response: http.ServerResponse) => Promise<void>): Promise<{ url: string; [Symbol.asyncDispose]: () => Promise<void>; }> {
	const server = http.createServer(function(request, response) {
		let body = '';
		request.setEncoding('utf-8');
		request.on('data', function(chunk: string) {
			body += chunk;
		});
		request.on('end', function() {
			handle(body, response).catch(function(error: unknown) {
				response.statusCode = 599;
				response.end(String(error));
			});
		});
	});

	await new Promise<void>(function(resolve) {
		server.listen(0, resolve);
	});

	const address = server.address();
	if (address === null || typeof address !== 'object') {
		throw(new Error('internal error: stub server has no port'));
	}

	return({
		url: `http://localhost:${address.port}`,
		[Symbol.asyncDispose]: async function() {
			server.closeAllConnections();
			await new Promise<void>(function(resolve) {
				server.close(function() {
					resolve();
				});
			});
		}
	});
}

function answer(response: http.ServerResponse, status: number, body: string, headers: { [name: string]: string; } = { 'Content-Type': 'application/json' }): void {
	response.writeHead(status, headers);
	response.end(body);
}

/* Wait for `promise`, but not longer than `ms` */
async function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>(function(_ignore_resolve, reject) {
		timer = setTimeout(function() {
			reject(new Error(`Timed out waiting for ${label}`));
		}, ms);
	});

	try {
		return(await Promise.race([promise, timeout]));
	} finally {
		clearTimeout(timer);
	}
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	try {
		const result = await promise;
		return({ unexpectedResult: result });
	} catch (error) {
		return(error);
	}
}

type Harness = Awaited<ReturnType<typeof makeEnv>>;

/* A sponsor that refuses every request, published under `root` as "bank"; stopped when disposed */
async function refusingSponsor(harness: Harness): Promise<{ root: Account; payer: Account; [Symbol.asyncDispose]: () => Promise<void>; }> {
	const payer = await harness.newFunded();
	const server = new KeetaNetFeeSponsorAnchorHTTPServer(harness.serverConfig([payer], {
		isSponsored: async function() {
			return(false);
		}
	}));
	await server.start();
	const root = await harness.publishRoot({ bank: await server.serviceMetadata() });
	return({
		root,
		payer,
		[Symbol.asyncDispose]: async function() {
			await server[Symbol.asyncDispose]();
		}
	});
}

/*
 * A proxy in front of a real sponsor. It forwards the request, waits for
 * the sponsor's answer, and then treats the client as `respond` says.
 */
async function proxiedSponsor(harness: Harness, payer: Account, respond: (sponsorStatus: number, response: http.ServerResponse) => void): Promise<{ root: Account; events: string[]; [Symbol.asyncDispose]: () => Promise<void>; }> {
	const events: string[] = [];
	let sponsorPort = 0;
	const proxy = await startStub(async function(body, response) {
		const forwarded = await fetch(`http://localhost:${sponsorPort}/api/sponsor`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body
		});
		await forwarded.text();
		events.push(`sponsor-answered:${forwarded.status}`);
		respond(forwarded.status, response);
	});

	const server = new KeetaNetFeeSponsorAnchorHTTPServer(harness.serverConfig([payer], { url: proxy.url }));
	await server.start();
	sponsorPort = server.port;
	const root = await harness.publishRoot({ proxied: await server.serviceMetadata() });

	return({
		root,
		events,
		[Symbol.asyncDispose]: async function() {
			await proxy[Symbol.asyncDispose]();
			await server[Symbol.asyncDispose]();
		}
	});
}

/* The getVoteStaple calls made while `run` runs: how many for `hash`, and the hashes of all of them */
async function lookupsDuring<T>(harness: Harness, hash: string, run: () => Promise<T>): Promise<{ value: T; lookups: number; hashes: string[]; }> {
	const spy = vi.spyOn(harness.env.client, 'getVoteStaple');
	try {
		const value = await run();
		const hashes = spy.mock.calls.map(function([called]) {
			return(String(called));
		});
		return({
			value,
			lookups: hashes.filter(function(called) {
				return(called === hash);
			}).length,
			hashes
		});
	} finally {
		spy.mockRestore();
	}
}

/**
 * Record the answers to requests made with `fetch` to the given URLs: the
 * status and the refusal reason, if any
 */
function recordSponsorAnswers(urls: string[]): { list: { url: string; status: number; reason: unknown; }[]; stop: () => void; } {
	const list: { url: string; status: number; reason: unknown; }[] = [];
	const realFetch = globalThis.fetch.bind(globalThis);
	const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async function(input, init) {
		const response = await realFetch(input, init);
		let url: string;
		if (typeof input === 'string') {
			url = input;
		} else if (input instanceof URL) {
			url = input.toString();
		} else {
			url = input.url;
		}

		if (urls.includes(url)) {
			let body: unknown;
			try {
				body = await response.clone().json();
			} catch {
				body = undefined;
			}
			const reason = typeof body === 'object' && body !== null && 'reason' in body ? body.reason : undefined;
			list.push({ url, status: response.status, reason });
		}

		return(response);
	});

	return({
		list,
		stop: function() {
			spy.mockRestore();
		}
	});
}

test('T7: end to end through the resolver, with a builder and with a list of blocks that the caller empties right after the call', async function() {
	const harness = await makeEnv();
	const payer = await harness.newFunded();
	const recipient = newAccount();
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(harness.serverConfig([payer]));
	await server.start();
	const root = await harness.publishRoot({ bank: await server.serviceMetadata() });

	for (const input of ['builder', 'list'] as const) {
		const user = await harness.newUser();
		const client = new FeeSponsor.Client(user.userClient, { root });
		const before = await harness.ledgerState([user.account, payer, recipient]);

		let result: Awaited<ReturnType<typeof client.sponsor>>;
		let submitted: string[] | undefined;
		if (input === 'builder') {
			const builder = user.userClient.initBuilder();
			builder.send(recipient, AMOUNT, harness.base);
			result = await client.sponsor(builder);
		} else {
			const blocks = await harness.sendBlocks(user.userClient, recipient);
			submitted = blocks.map(function(block) {
				return(block.hash.toString());
			});
			const pending = client.sponsor(blocks);
			blocks.splice(0);
			result = await pending;
		}

		expect({ input, paidBy: result.paidBy }).toEqual({ input, paidBy: 'sponsor' });
		expect(result.feeAccount?.comparePublicKey(payer)).toBe(true);
		const hashes = result.blocks.map(function(block) {
			return(block.hash.toString());
		});
		expect(hashes).toHaveLength(1);
		if (submitted !== undefined) {
			expect(hashes).toEqual(submitted);
		}
		expect(result.blocks.some(function(block) {
			return(block.purpose === KeetaNet.lib.Block.Purpose.FEE);
		})).toBe(false);
		const staple = await harness.env.client.getVoteStaple(hashes[0] ?? '');
		expect(result.blocksHash).toBe(staple?.blocksHash.toString());

		const after = await harness.ledgerState([user.account, payer, recipient]);
		expect(after[0]?.balance).toBe((before[0]?.balance ?? 0n) - AMOUNT);
		expect(after[1]?.balance).toBe((before[1]?.balance ?? 0n) - 1n);
		expect(after[2]?.balance).toBe((before[2]?.balance ?? 0n) + AMOUNT);
	}
}, 60_000);

test('T14: a refusal, for either reason, is thrown as it is without the fallback, and nothing is published; with the fallback the same blocks are published self-paid', async function() {
	const harness = await makeEnv();
	harness.env.fees.setAmount(5n);
	const payerA = await harness.newFunded();
	const payerB = await harness.newFunded();
	const recipient = newAccount();
	await using notSponsored = new KeetaNetFeeSponsorAnchorHTTPServer(harness.serverConfig([payerA], {
		isSponsored: async function() {
			return(false);
		}
	}));
	await using overBudget = new KeetaNetFeeSponsorAnchorHTTPServer(harness.serverConfig([payerB], { budget: 4n }));
	await notSponsored.start();
	await overBudget.start();
	const root = await harness.publishRoot({
		'not-sponsored': await notSponsored.serviceMetadata(),
		'over-budget': await overBudget.serviceMetadata()
	});

	const sponsorURLs: { [providerID: string]: string; } = {
		'not-sponsored': new URL('/api/sponsor', notSponsored.url).toString(),
		'over-budget': new URL('/api/sponsor', overBudget.url).toString()
	};

	for (const [providerID, reason] of [['not-sponsored', 'not-sponsored'], ['over-budget', 'fee-over-budget']] as const) {
		const user = await harness.newUser();
		const client = new FeeSponsor.Client(user.userClient, { root });
		const blocks = await harness.sendBlocks(user.userClient, recipient);
		const before = await harness.ledgerState([user.account, payerA, payerB, recipient]);

		/* Records whether the account holds a vote at the moment a self-paid publish starts */
		const realTransmit = user.userClient.transmit.bind(user.userClient);
		const pendingAtSelfPay: unknown[] = [];
		const selfPay = vi.spyOn(user.userClient, 'transmit').mockImplementation(async function(transmitBlocks, options) {
			pendingAtSelfPay.push(await harness.env.client.getPendingBlock(user.account));
			return(await realTransmit(transmitBlocks, options));
		});

		/* Without the fallback: the refusal of the chosen provider, and nothing happened */
		const error = await rejectionOf(client.sponsor(blocks, { providerID }));
		expect({ providerID, refused: Errors.Refused.isInstance(error) }).toEqual({ providerID, refused: true });
		expect(error).toMatchObject({ reason });
		expect(selfPay).toHaveBeenCalledTimes(0);
		expect(await harness.ledgerState([user.account, payerA, payerB, recipient])).toEqual(before);
		expect(await harness.env.client.getPendingBlock(user.account)).toBeNull();

		/* With the fallback: only the chosen provider is asked, once, and it refuses for its own reason; then one self-paid publish, without a lock, with the quotes that were checked */
		const answers = recordSponsorAnswers(Object.values(sponsorURLs));
		let result: Awaited<ReturnType<typeof client.sponsor>>;
		try {
			result = await client.sponsor(blocks, { providerID, fallbackToSelfPay: true });
		} finally {
			answers.stop();
		}
		expect(answers.list).toEqual([{ url: sponsorURLs[providerID], status: 403, reason }]);
		expect(selfPay).toHaveBeenCalledTimes(1);
		expect(pendingAtSelfPay).toEqual([null]);
		expect(selfPay.mock.calls[0]?.[1]?.quotes?.length ?? 0).toBeGreaterThan(0);
		selfPay.mockRestore();

		expect(result.paidBy).toBe('self');
		expect(result.feeAccount?.comparePublicKey(user.account)).toBe(true);
		const after = await harness.ledgerState([user.account, payerA, payerB, recipient]);
		expect(after[0]?.balance).toBe((before[0]?.balance ?? 0n) - AMOUNT - 5n);
		expect(after[1]).toEqual(before[1]);
		expect(after[2]).toEqual(before[2]);
		expect(after[3]?.balance).toBe((before[3]?.balance ?? 0n) + AMOUNT);
	}
}, 60_000);

test('T14b: a sponsor that refuses after it left a vote makes the fallback report an unknown outcome', async function() {
	const harness = await makeEnv();
	const user = await harness.newUser();
	const recipient = newAccount();

	/* A dishonest sponsor: it asks for votes, fails to pay, and then answers with a refusal */
	await using stub = await startStub(async function(body, response) {
		const parsed: unknown = JSON.parse(body);
		const encoded = typeof parsed === 'object' && parsed !== null && 'blocks' in parsed && Array.isArray(parsed.blocks) ? parsed.blocks : [];
		const blocks = encoded.map(function(entry: unknown) {
			return(new KeetaNet.lib.Block(String(entry)));
		});
		try {
			await harness.env.client.transmit(blocks, {
				generateFeeBlock: async function() {
					throw(new Error('the stub does not pay'));
				}
			});
		} catch {
			/* Expected: the votes were given, nothing was published */
		}

		const refusal = new Errors.Refused({ reason: 'not-sponsored' }).asErrorResponse('application/json');
		answer(response, refusal.statusCode, refusal.error);
	});
	const root = await harness.publishRoot({ dishonest: stubEntry(`${stub.url}/api/sponsor`) });

	const client = new FeeSponsor.Client(user.userClient, { root });
	const blocks = await harness.sendBlocks(user.userClient, recipient);
	const before = await harness.ledgerState([user.account, recipient]);

	/* Record the self-paid attempt and how it failed */
	const realTransmit = user.userClient.transmit.bind(user.userClient);
	const attemptErrors: unknown[] = [];
	const selfPay = vi.spyOn(user.userClient, 'transmit').mockImplementation(async function(transmitBlocks, options) {
		try {
			return(await realTransmit(transmitBlocks, options));
		} catch (attemptError) {
			attemptErrors.push(attemptError);
			throw(attemptError);
		}
	});

	const error = await rejectionOf(client.sponsor(blocks, { fallbackToSelfPay: true }));
	expect(error).toBeInstanceOf(KeetaFeeSponsorAnchorOutcomeUnknownError);
	expect(selfPay).toHaveBeenCalledTimes(1);
	expect(attemptErrors).toHaveLength(1);
	expect(error instanceof Error ? error.cause : undefined).toBe(attemptErrors[0]);
	selfPay.mockRestore();

	expect(await harness.ledgerState([user.account, recipient])).toEqual(before);
	expect(await harness.env.client.getPendingBlock(user.account)).not.toBeNull();

	expect(await user.userClient.recover(true)).not.toBeNull();
	expect(await harness.balance(user.account)).toBe((before[0]?.balance ?? 0n) - AMOUNT - 1n);
	expect(await harness.balance(recipient)).toBe((before[1]?.balance ?? 0n) + AMOUNT);
}, 60_000);

test.each([false, true])('T15a: a sponsor that does not answer in time and publishes nothing is an unknown outcome, without a self-paid publish (fallbackToSelfPay %s)', async function(fallbackToSelfPay) {
	const harness = await makeEnv();
	const payer = await harness.newFunded();
	const user = await harness.newUser();
	const recipient = newAccount();

	const gate = deferred<boolean>();
	const returned = deferred();
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(harness.serverConfig([payer], {
		isSponsored: async function() {
			const allowed = await gate.promise;
			returned.resolve();
			return(allowed);
		}
	}));
	await server.start();
	const root = await harness.publishRoot({ slow: await server.serviceMetadata() });

	const client = new FeeSponsor.Client(user.userClient, { root });
	const blocks = await harness.sendBlocks(user.userClient, recipient);
	const before = await harness.ledgerState([user.account, payer, recipient]);
	const selfPay = vi.spyOn(user.userClient, 'transmit');

	/* The policy is released whatever happens, and the server is awaited before the checks */
	let error: unknown;
	try {
		error = await rejectionOf(client.sponsor(blocks, { timeoutMs: 500, fallbackToSelfPay }));
	} finally {
		gate.resolve(false);
	}
	await within(returned.promise, 30_000, 'the policy to return');
	await server.stop();

	expect(error).toBeInstanceOf(KeetaFeeSponsorAnchorOutcomeUnknownError);
	expect(selfPay).toHaveBeenCalledTimes(0);
	expect(await harness.ledgerState([user.account, payer, recipient])).toEqual(before);
	expect(await harness.env.client.getPendingBlock(user.account)).toBeNull();
}, 60_000);

test('T15b: a lost answer after the sponsor published is found by the ledger lookup, without a self-paid publish', async function() {
	const harness = await makeEnv();
	const payer = await harness.newFunded();
	const user = await harness.newUser();
	const recipient = newAccount();
	await using proxied = await proxiedSponsor(harness, payer, function() {
		/* The response to the client is never written */
	});

	const client = new FeeSponsor.Client(user.userClient, { root: proxied.root });
	const blocks = await harness.sendBlocks(user.userClient, recipient);
	const before = await harness.ledgerState([user.account, payer, recipient]);

	const realTransmit = user.userClient.transmit.bind(user.userClient);
	vi.spyOn(user.userClient, 'transmit').mockImplementation(async function(transmitBlocks, options) {
		proxied.events.push('self-transmit');
		return(await realTransmit(transmitBlocks, options));
	});

	const result = await client.sponsor(blocks, { timeoutMs: 2_000, fallbackToSelfPay: true });

	/* The sponsor answered the proxy; the client found the staple without publishing itself */
	expect(proxied.events).toEqual(['sponsor-answered:200']);
	expect(result.paidBy).toBe('sponsor');
	expect(result.feeAccount?.comparePublicKey(payer)).toBe(true);

	const after = await harness.ledgerState([user.account, payer, recipient]);
	expect(after[0]?.balance).toBe((before[0]?.balance ?? 0n) - AMOUNT);
	expect(after[1]?.balance).toBe((before[1]?.balance ?? 0n) - 1n);
	expect(after[2]?.balance).toBe((before[2]?.balance ?? 0n) + AMOUNT);
}, 60_000);

test('T16: every other answer or failure rejects and never falls back', async function() {
	const harness = await makeEnv();
	const user = await harness.newUser();
	const other = await harness.newUser();
	const recipient = newAccount();

	/* A reachable target for the redirect, which must never be asked */
	let redirectTargetHits = 0;
	await using redirectTarget = await startStub(async function(_ignore_body, response) {
		redirectTargetHits++;
		answer(response, 200, JSON.stringify({ ok: true, published: true, blocksHash: 'AA', feeAccount: null }));
	});

	const refusal: unknown = JSON.parse(new Errors.Refused({ reason: 'not-sponsored' }).asErrorResponse('application/json').error);
	const unavailable: unknown = JSON.parse(new Errors.Unavailable({ reason: 'no-payer' }).asErrorResponse('application/json').error);
	const certificate: unknown = JSON.parse(new KeetaAnchorCertificateRequiredError({ acceptedIssuers: [], kind: 'untrusted' }).asErrorResponse('application/json').error);
	if (typeof refusal !== 'object' || refusal === null || typeof unavailable !== 'object' || unavailable === null) {
		throw(new Error('internal error: an error body is not an object'));
	}
	const success = { ok: true, published: true, blocksHash: 'AA', feeAccount: null };
	const UNEXPECTED = 'Unexpected answer from the fee sponsor';
	const MAY_BE_LOCKED = 'The blocks may have been published, or the account may be locked. Check with getVoteStaple(blockHash)';

	/*
	 * What the sponsor answers, what the client must report (part of the
	 * message, or the class), and how often it looks at the ledger first:
	 * once after a server error, a transport failure or a body that did
	 * not arrive, otherwise never
	 */
	type Expected = string | (new (...args: never[]) => Error);
	const answers: { name: string; status: number; body?: unknown; write?: (response: http.ServerResponse) => void; timeoutMs?: number; expected: Expected; lookups: number; }[] = [
		/* A typed "not published" body with the wrong status, or not exactly typed */
		{ name: 'refusal with status 500', status: 500, body: refusal, expected: `${UNEXPECTED} (HTTP 500). ${MAY_BE_LOCKED}`, lookups: 1 },
		{ name: 'refusal with status 503', status: 503, body: refusal, expected: `${UNEXPECTED} (HTTP 503)`, lookups: 1 },
		{ name: 'refusal with an unknown reason', status: 403, body: { ...refusal, reason: 'because' }, expected: `${UNEXPECTED} (HTTP 403)`, lookups: 0 },
		{ name: 'refusal that says published', status: 403, body: { ...refusal, published: true }, expected: `${UNEXPECTED} (HTTP 403)`, lookups: 0 },
		{ name: 'refusal without published', status: 403, body: { ...refusal, published: undefined }, expected: `${UNEXPECTED} (HTTP 403)`, lookups: 0 },
		/* Would select an inherited property of the shared error class lookup */
		{ name: 'refusal named constructor', status: 403, body: { ...refusal, name: 'constructor', KeetaFeeSponsorAnchorRefusedErrorObjectTypeID: 'fa9ff5c8-27e2-48df-817d-c9e3dc72d215' }, expected: `${UNEXPECTED} (HTTP 403)`, lookups: 0 },
		{ name: 'unavailable with status 500', status: 500, body: unavailable, expected: `${UNEXPECTED} (HTTP 500). ${MAY_BE_LOCKED}`, lookups: 1 },
		{ name: 'unavailable with status 403', status: 403, body: unavailable, expected: `${UNEXPECTED} (HTTP 403)`, lookups: 0 },
		{ name: 'unavailable with an unknown reason', status: 503, body: { ...unavailable, reason: 'because' }, expected: `${UNEXPECTED} (HTTP 503)`, lookups: 1 },
		{ name: 'unavailable that says published', status: 503, body: { ...unavailable, published: true }, expected: `${UNEXPECTED} (HTTP 503)`, lookups: 1 },
		/* Other answers */
		{ name: 'certificate error', status: 403, body: certificate, expected: KeetaAnchorCertificateRequiredError, lookups: 0 },
		{ name: 'malformed 403', status: 403, body: '{', expected: `${UNEXPECTED} (HTTP 403)`, lookups: 0 },
		{ name: '200 that is not ok', status: 200, body: { ...success, ok: false }, expected: `${UNEXPECTED} (HTTP 200)`, lookups: 0 },
		{ name: '200 whose fee account is not an account', status: 200, body: { ...success, feeAccount: 'not-an-account' }, expected: `${UNEXPECTED} (HTTP 200): feeAccount is not an account`, lookups: 0 },
		{
			name: '500 whose body stalls', status: 500, timeoutMs: 500, expected: `${UNEXPECTED} (HTTP 500): its body did not arrive in time. ${MAY_BE_LOCKED}`, lookups: 1,
			write: function(response) {
				response.writeHead(500, { 'Content-Type': 'application/json' });
				response.write('{"ok":false,');
			}
		},
		{
			name: 'redirect', status: 302, expected: TypeError, lookups: 1,
			write: function(response) {
				answer(response, 302, '', { 'Location': `${redirectTarget.url}/api/sponsor` });
			}
		}
	];

	let current = answers[0];
	let stubHits = 0;
	await using stub = await startStub(async function(_ignore_body, response) {
		stubHits++;
		if (current?.write !== undefined) {
			current.write(response);
		} else {
			answer(response, current?.status ?? 599, typeof current?.body === 'string' ? current.body : JSON.stringify(current?.body));
		}
	});

	/* A port that was just closed */
	let closedURL: string;
	{
		await using closing = await startStub(async function() {
			/* never used */
		});
		closedURL = closing.url;
	}

	const root = await harness.publishRoot({
		stub: stubEntry(`${stub.url}/api/sponsor`),
		closed: stubEntry(`${closedURL}/api/sponsor`),
		optional: stubEntry(`${stub.url}/api/sponsor`, 'optional')
	});
	const emptyRoot = await harness.newFunded();
	await setResolverInfo(emptyRoot, harness.env.userClient, { version: 1, currencyMap: {}, services: {}});

	const client = new FeeSponsor.Client(user.userClient, { root });
	const blocks = await harness.sendBlocks(user.userClient, recipient);
	const blocksOfOther = await harness.sendBlocks(other.userClient, recipient);
	const before = await harness.ledgerState([user.account, other.account, recipient]);
	const selfPay = vi.spyOn(user.userClient, 'transmit');
	const stapleLookup = vi.spyOn(harness.env.client, 'getVoteStaple');

	const results: { name: string; outcome: unknown; lookups: number; expected: Expected; expectedLookups: number; }[] = [];
	async function outcomeOf(name: string, expected: Expected, expectedLookups: number, promise: Promise<unknown>): Promise<void> {
		const lookupsBefore = stapleLookup.mock.calls.length;
		const outcome = await rejectionOf(promise);
		results.push({ name, outcome, lookups: stapleLookup.mock.calls.length - lookupsBefore, expected, expectedLookups });
	}

	for (const row of answers) {
		current = row;
		await outcomeOf(row.name, row.expected, row.lookups, client.sponsor(blocks, { providerID: 'stub', fallbackToSelfPay: true, timeoutMs: row.timeoutMs ?? 30_000 }));
	}
	expect(stubHits).toBe(answers.length);

	/* Failures before or instead of an answer */
	await outcomeOf('closed port', TypeError, 1, client.sponsor(blocks, { providerID: 'closed', fallbackToSelfPay: true }));
	await outcomeOf('no provider', 'No fee sponsor found', 0, new FeeSponsor.Client(user.userClient, { root: emptyRoot }).sponsor(blocks, { fallbackToSelfPay: true }));
	await outcomeOf('authentication not required', 'must require keeta-account authentication', 0, client.sponsor(blocks, { providerID: 'optional', fallbackToSelfPay: true }));
	await outcomeOf('blocks of another account', 'does not belong to the account of this client', 0, client.sponsor(blocksOfOther, { providerID: 'stub', fallbackToSelfPay: true }));
	stapleLookup.mockRestore();
	expect(stubHits).toBe(answers.length);
	expect(redirectTargetHits).toBe(0);

	/* None is a result, and none is passed on as a typed "not published" answer */
	for (const { name, outcome } of results) {
		expect({ name, isError: outcome instanceof Error }).toEqual({ name, isError: true });
		expect({ name, refusal: Errors.Refused.isInstance(outcome) }).toEqual({ name, refusal: false });
		expect({ name, unavailable: Errors.Unavailable.isInstance(outcome) }).toEqual({ name, unavailable: false });
	}

	for (const { name, outcome, lookups, expected, expectedLookups } of results) {
		if (typeof expected === 'string') {
			expect(String(outcome), name).toContain(expected);
		} else {
			expect(outcome, name).toBeInstanceOf(expected);
		}
		expect({ name, lookups }).toEqual({ name, lookups: expectedLookups });
	}

	/* A body that stalls is a server error the caller can check and recover from, not an unknown outcome */
	const stalled = results.find(function(result) {
		return(result.name === '500 whose body stalls');
	});
	expect(String(stalled?.outcome)).toContain('userClient.recover(true)');
	expect(stalled?.outcome).not.toBeInstanceOf(KeetaFeeSponsorAnchorOutcomeUnknownError);

	/* The refusal class itself refuses a body that does not say "not published" */
	await expect(Errors.Refused.fromJSON({ ...refusal, published: true })).rejects.toThrow('published must be false');
	expect(Errors.Refused.isInstance(await Errors.Refused.fromJSON(refusal))).toBe(true);

	/* Only a server error says that the account may be locked */
	const unknownReason = results.find(function(result) {
		return(result.name === 'refusal with an unknown reason');
	});
	expect(unknownReason).toBeDefined();
	expect(String(unknownReason?.outcome)).not.toContain('may be locked');

	expect(selfPay).toHaveBeenCalledTimes(0);
	expect(await harness.ledgerState([user.account, other.account, recipient])).toEqual(before);
}, 60_000);

test('T16b: the client refuses a UserClient that cannot sign for its own account', async function() {
	const harness = await makeEnv();
	const user = newAccount();
	const other = newAccount();

	const readOnly = new KeetaNet.UserClient({
		client: harness.env.client,
		network: harness.network,
		networkAlias: harness.networkAlias,
		signer: null,
		account: user,
		usePublishAid: false
	});
	expect(function() {
		return(new FeeSponsor.Client(readOnly, { root: user }));
	}).toThrow('has no signer');

	const mismatched = new KeetaNet.UserClient({
		client: harness.env.client,
		network: harness.network,
		networkAlias: harness.networkAlias,
		signer: user,
		account: other,
		usePublishAid: false
	});
	expect(function() {
		return(new FeeSponsor.Client(mismatched, { root: user }));
	}).toThrow('differs from its signer');
}, 60_000);

test('T17: the resolver returns plain and signed fee sponsors and skips an entry without the sponsor operation', async function() {
	const harness = await makeEnv();
	const payer = newAccount();
	const signer = newAccount();
	await using plainServer = new KeetaNetFeeSponsorAnchorHTTPServer(harness.serverConfig([payer]));
	await using signedServer = new KeetaNetFeeSponsorAnchorHTTPServer(harness.serverConfig([payer], { metadataSigner: signer }));
	await plainServer.start();
	await signedServer.start();

	const plainMetadata = await plainServer.serviceMetadata();
	const signedMetadata = await signedServer.serviceMetadata();
	expect(signedMetadata.signed).toBeDefined();

	// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
	const withoutSponsor = { operations: { other: 'http://localhost:9/api/other' }} as unknown as FeeSponsorEntry;
	const root = await harness.publishRoot({ plain: plainMetadata, signed: signedMetadata, broken: withoutSponsor });

	const resolver = new Resolver({ client: harness.env.userClient, root, trustedCAs: [] });
	const found = await resolver.lookup('feeSponsor', {});
	expect(Object.keys(found ?? {}).sort()).toEqual(['plain', 'signed']);

	for (const [id, metadata] of [['plain', plainMetadata], ['signed', signedMetadata]] as const) {
		const entry = found?.[id];
		expect(entry).toBeDefined();
		const operations = await entry?.operations('object');
		const sponsor = operations?.sponsor === undefined ? undefined : await Resolver.Metadata.fullyResolveValuizable(operations.sponsor);
		expect(sponsor).toEqual(metadata.operations.sponsor);
	}
}, 60_000);

test('T22: after a refusal on a fee-free network the fallback publishes without a fee block', async function() {
	const harness = await makeEnv();
	const payer = await harness.newFunded();
	const user = await harness.newUser();
	const recipient = newAccount();
	let policyCalls = 0;
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(harness.serverConfig([payer], {
		isSponsored: async function() {
			policyCalls++;
			return(false);
		}
	}));
	await server.start();
	const root = await harness.publishRoot({ bank: await server.serviceMetadata() });
	harness.env.fees.disable();

	const client = new FeeSponsor.Client(user.userClient, { root });
	const blocks = await harness.sendBlocks(user.userClient, recipient);
	const before = await harness.ledgerState([user.account, payer, recipient]);

	/* No lock on the account at the moment the self-paid publish starts */
	const realTransmit = user.userClient.transmit.bind(user.userClient);
	const pendingAtSelfPay: unknown[] = [];
	const selfPay = vi.spyOn(user.userClient, 'transmit').mockImplementation(async function(transmitBlocks, options) {
		pendingAtSelfPay.push(await harness.env.client.getPendingBlock(user.account));
		return(await realTransmit(transmitBlocks, options));
	});

	const result = await client.sponsor(blocks, { fallbackToSelfPay: true });
	expect(policyCalls).toBe(1);
	expect(selfPay).toHaveBeenCalledTimes(1);
	expect(pendingAtSelfPay).toEqual([null]);
	expect(result.paidBy).toBe('none');
	expect(result.feeAccount).toBeNull();

	const after = await harness.ledgerState([user.account, payer, recipient]);
	expect(after[0]?.balance).toBe((before[0]?.balance ?? 0n) - AMOUNT);
	expect(after[1]).toEqual(before[1]);
	expect(after[2]?.balance).toBe((before[2]?.balance ?? 0n) + AMOUNT);
}, 60_000);

test('T16c: a 200 that names the caller as fee account is reported as self-paid', async function() {
	const harness = await makeEnv();
	const user = await harness.newUser();
	const recipient = newAccount();

	await using stub = await startStub(async function(_ignore_body, response) {
		answer(response, 200, JSON.stringify({ ok: true, published: true, blocksHash: 'AA', feeAccount: user.account.publicKeyString.get() }));
	});
	const root = await harness.publishRoot({ stub: stubEntry(`${stub.url}/api/sponsor`) });

	const client = new FeeSponsor.Client(user.userClient, { root });
	const blocks = await harness.sendBlocks(user.userClient, recipient);
	const selfPay = vi.spyOn(user.userClient, 'transmit');

	const result = await client.sponsor(blocks, { fallbackToSelfPay: true });
	expect(result.paidBy).toBe('self');
	expect(result.feeAccount?.comparePublicKey(user.account)).toBe(true);
	expect(selfPay).toHaveBeenCalledTimes(0);
}, 60_000);

test('T26: a self-paid publish that does not report a publish, with the blocks not on the ledger, is an unknown outcome', async function() {
	const harness = await makeEnv();
	await using refusing = await refusingSponsor(harness);
	const { root, payer } = refusing;
	const user = await harness.newUser();
	const recipient = newAccount();

	/* A usable staple from a real publish of someone else, so only the flag is wrong */
	const bystander = await harness.newUser();
	const realResult = await bystander.userClient.transmit(await harness.sendBlocks(bystander.userClient, recipient, 1n));
	expect(realResult.publish).toBe(true);

	const client = new FeeSponsor.Client(user.userClient, { root });
	const blocks = await harness.sendBlocks(user.userClient, recipient);
	const before = await harness.ledgerState([user.account, payer, recipient]);

	const selfPay = vi.spyOn(user.userClient, 'transmit').mockResolvedValueOnce({ ...realResult, publish: false });

	const error = await rejectionOf(client.sponsor(blocks, { fallbackToSelfPay: true }));
	expect(error).toBeInstanceOf(KeetaFeeSponsorAnchorOutcomeUnknownError);
	expect(selfPay).toHaveBeenCalledTimes(1);
	const cause = error instanceof Error ? error.cause : undefined;
	expect(String(cause)).toContain('The self-paid publish was not accepted');

	expect(await harness.ledgerState([user.account, payer, recipient])).toEqual(before);
	expect(await harness.env.client.getPendingBlock(user.account)).toBeNull();
}, 60_000);

test('T27: a timeout that is not a finite number above 0 is refused before anything is sent', async function() {
	const harness = await makeEnv();
	const user = await harness.newUser();
	const recipient = newAccount();

	let stubHits = 0;
	await using stub = await startStub(async function(_ignore_body, response) {
		stubHits++;
		answer(response, 200, JSON.stringify({ ok: true, published: true, blocksHash: 'AA', feeAccount: null }));
	});
	const root = await harness.publishRoot({ stub: stubEntry(`${stub.url}/api/sponsor`) });

	const client = new FeeSponsor.Client(user.userClient, { root });
	const blocks = await harness.sendBlocks(user.userClient, recipient);
	const selfPay = vi.spyOn(user.userClient, 'transmit');

	for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
		const error = await rejectionOf(client.sponsor(blocks, { timeoutMs, fallbackToSelfPay: true }));
		expect({ timeoutMs, message: String(error) }).toEqual({ timeoutMs, message: 'Error: timeoutMs must be a finite number above 0' });
	}

	expect(stubHits).toBe(0);
	expect(selfPay).toHaveBeenCalledTimes(0);
}, 60_000);

/* Two chained blocks of a fresh account, each sending `amount`, made without the network */
async function chainedSends(harness: Harness, account: Account, to: Account, amount: bigint): Promise<Block[]> {
	const first = await (new KeetaNet.lib.Block.Builder({
		version: 2,
		network: harness.network,
		previous: KeetaNet.lib.Block.NO_PREVIOUS,
		account,
		signer: account,
		operations: [{ type: KeetaNet.lib.Block.OperationType.SEND, to, token: harness.base, amount }]
	})).seal();
	const second = await (new KeetaNet.lib.Block.Builder({
		version: 2,
		network: harness.network,
		previous: first.hash.toString(),
		account,
		signer: account,
		operations: [{ type: KeetaNet.lib.Block.OperationType.SEND, to, token: harness.base, amount }]
	})).seal();
	return([first, second]);
}

/* A second token, made with fees switched off; the first account of the network holds its supply */
async function newToken(harness: Harness): Promise<TokenAddress> {
	const issuer = harness.env.userClient;
	harness.env.fees.disable();
	try {
		const { account: token } = await issuer.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN);
		if (!token.isToken()) {
			throw(new Error('internal error: the identifier is not a token'));
		}

		await issuer.setInfo({
			name: '',
			description: '',
			metadata: '',
			defaultPermission: new KeetaNet.lib.Permissions(['ACCESS'])
		}, { account: token });
		await issuer.modTokenSupplyAndBalance(1_000_000n, token);
		return(token);
	} finally {
		harness.env.fees.enable();
	}
}

async function giveToken(harness: Harness, token: TokenAddress, to: Account, amount: bigint): Promise<void> {
	harness.env.fees.disable();
	try {
		await harness.env.userClient.send(to, amount, token);
	} finally {
		harness.env.fees.enable();
	}
}

test('T30a: after a no-payer answer the fallback publishes self-paid; without it the 503 is thrown as it is', async function() {
	const harness = await makeEnv();
	const payer = newAccount();
	const recipient = newAccount();
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(harness.serverConfig([payer]));
	await server.start();
	const root = await harness.publishRoot({ bank: await server.serviceMetadata() });

	/* Without the fallback */
	const userA = await harness.newUser();
	const clientA = new FeeSponsor.Client(userA.userClient, { root });
	const blocksA = await harness.sendBlocks(userA.userClient, recipient);
	const selfPayA = vi.spyOn(userA.userClient, 'transmit');
	const error = await rejectionOf(clientA.sponsor(blocksA));
	expect(Errors.Unavailable.isInstance(error)).toBe(true);
	expect(error).toMatchObject({ reason: 'no-payer', statusCode: 503, retryable: true });
	expect(String(error)).not.toContain('may be locked');
	expect(selfPayA).toHaveBeenCalledTimes(0);
	expect(await harness.env.client.getPendingBlock(userA.account)).toBeNull();

	/* With the fallback */
	const userB = await harness.newUser();
	const clientB = new FeeSponsor.Client(userB.userClient, { root });
	const blocksB = await harness.sendBlocks(userB.userClient, recipient);
	const before = await harness.ledgerState([userB.account, recipient]);
	const result = await clientB.sponsor(blocksB, { fallbackToSelfPay: true });
	expect(result.paidBy).toBe('self');
	const after = await harness.ledgerState([userB.account, recipient]);
	expect(after[0]?.balance).toBe((before[0]?.balance ?? 0n) - AMOUNT - 1n);
	expect(after[1]?.balance).toBe((before[1]?.balance ?? 0n) + AMOUNT);
}, 60_000);

test('T30b: after a busy or internal-error answer the fallback publishes self-paid, and a user who cannot pay the fee is stopped by the same check; without the fallback that answer is thrown', async function() {
	const harness = await makeEnv();
	harness.env.fees.setAmount(3n);
	const recipient = newAccount();

	let stubReason: 'busy' | 'internal-error' = 'busy';
	await using stub = await startStub(async function(_ignore_body, response) {
		const unavailable = new Errors.Unavailable({ reason: stubReason }).asErrorResponse('application/json');
		answer(response, unavailable.statusCode, unavailable.error);
	});
	const root = await harness.publishRoot({ stub: stubEntry(`${stub.url}/api/sponsor`) });

	const providerID = 'stub';
	for (const reason of ['busy', 'internal-error'] as const) {
		stubReason = reason;

		/* Without the fallback */
		const userA = await harness.newUser();
		const selfPayA = vi.spyOn(userA.userClient, 'transmit');
		const error = await rejectionOf(new FeeSponsor.Client(userA.userClient, { root }).sponsor(await harness.sendBlocks(userA.userClient, recipient), { providerID }));
		expect({ reason, unavailable: Errors.Unavailable.isInstance(error) }).toEqual({ reason, unavailable: true });
		expect(error).toMatchObject({ reason, statusCode: 503, retryable: true });
		expect(String(error)).not.toContain('may be locked');
		expect(selfPayA).toHaveBeenCalledTimes(0);
		expect(await harness.env.client.getPendingBlock(userA.account)).toBeNull();

		/* With the fallback, a user who can pay */
		const userB = await harness.newUser();
		const before = await harness.balance(userB.account);
		const result = await new FeeSponsor.Client(userB.userClient, { root }).sponsor(await harness.sendBlocks(userB.userClient, recipient), { providerID, fallbackToSelfPay: true });
		expect(result.paidBy).toBe('self');
		expect(result.feeAccount?.comparePublicKey(userB.account)).toBe(true);
		expect(await harness.balance(userB.account)).toBe(before - AMOUNT - 3n);

		/* With the fallback, a user who cannot pay the fee on top of the send */
		const poor = await harness.newFunded(20n);
		const poorClient = harness.clientFor(poor);
		const selfPay = vi.spyOn(poorClient, 'transmit');
		const poorError = await rejectionOf(new FeeSponsor.Client(poorClient, { root }).sponsor(await harness.sendBlocks(poorClient, recipient, 20n), { providerID, fallbackToSelfPay: true }));
		expect({ reason, unavailable: Errors.Unavailable.isInstance(poorError) }).toEqual({ reason, unavailable: true });
		expect(poorError).toMatchObject({ reason });
		expect(selfPay).toHaveBeenCalledTimes(0);
		expect(await harness.env.client.getPendingBlock(poor)).toBeNull();
	}
}, 60_000);

test('T35a: a user who cannot pay the fee on top of the send is not locked by the fallback', async function() {
	const harness = await makeEnv();
	harness.env.fees.setAmount(3n);
	const recipient = newAccount();
	await using refusing = await refusingSponsor(harness);

	const user = await harness.newFunded(20n);
	const userClient = harness.clientFor(user);
	const client = new FeeSponsor.Client(userClient, { root: refusing.root });
	const blocks = await harness.sendBlocks(userClient, recipient, 20n);
	const before = await harness.ledgerState([user, refusing.payer, recipient]);
	const selfPay = vi.spyOn(userClient, 'transmit');

	const error = await rejectionOf(client.sponsor(blocks, { fallbackToSelfPay: true }));
	expect(Errors.Refused.isInstance(error)).toBe(true);
	expect(selfPay).toHaveBeenCalledTimes(0);
	expect(await harness.env.client.getPendingBlock(user)).toBeNull();
	expect(await harness.ledgerState([user, refusing.payer, recipient])).toEqual(before);
}, 60_000);

test('T35b and T35c: exactly enough is published; two blocks that use up the reserve are not', async function() {
	const harness = await makeEnv();
	harness.env.fees.setAmount(3n);
	const recipient = newAccount();
	await using refusing = await refusingSponsor(harness);

	/* T35b: 23 to send 20 with a fee of 3 */
	const exact = await harness.newFunded(23n);
	const exactClient = harness.clientFor(exact);
	const result = await new FeeSponsor.Client(exactClient, { root: refusing.root }).sponsor(await harness.sendBlocks(exactClient, recipient, 20n), { fallbackToSelfPay: true });
	expect(result.paidBy).toBe('self');
	expect(await harness.balance(exact)).toBe(0n);

	/* T35c: 25 to send 12 twice with a fee of 3 */
	const short = await harness.newFunded(25n);
	const shortClient = harness.clientFor(short);
	const blocks = await chainedSends(harness, short, recipient, 12n);
	const before = await harness.ledgerState([short, recipient]);
	const selfPay = vi.spyOn(shortClient, 'transmit');
	const error = await rejectionOf(new FeeSponsor.Client(shortClient, { root: refusing.root }).sponsor(blocks, { fallbackToSelfPay: true }));
	expect(Errors.Refused.isInstance(error)).toBe(true);
	expect(selfPay).toHaveBeenCalledTimes(0);
	expect(await harness.env.client.getPendingBlock(short)).toBeNull();
	expect(await harness.ledgerState([short, recipient])).toEqual(before);
}, 60_000);

test('T35d and T35e: fee options the check does not know stop the fallback, unless the check is switched off', async function() {
	const harness = await makeEnv();
	harness.env.fees.setAmount(3n);
	const recipient = newAccount();
	await using refusing = await refusingSponsor(harness);

	function clientWith(account: Account, options: { feeToken?: typeof harness.base; prioritizeUserFeeTokens?: boolean; }): UserClient {
		return(new KeetaNet.UserClient({
			client: harness.env.client,
			network: harness.network,
			networkAlias: harness.networkAlias,
			signer: account,
			usePublishAid: false,
			...options
		}));
	}

	/* T35d: ample funds, but fee options the check does not know */
	for (const options of [{ feeToken: harness.base }, { prioritizeUserFeeTokens: true }]) {
		const user = await harness.newFunded();
		const userClient = clientWith(user, options);
		const selfPay = vi.spyOn(userClient, 'transmit');
		const error = await rejectionOf(new FeeSponsor.Client(userClient, { root: refusing.root }).sponsor(await harness.sendBlocks(userClient, recipient), { fallbackToSelfPay: true }));
		expect({ options: Object.keys(options), refused: Errors.Refused.isInstance(error) }).toEqual({ options: Object.keys(options), refused: true });
		expect(selfPay).toHaveBeenCalledTimes(0);
	}

	/* T35e: the check switched off, for a user who can pay */
	const user = await harness.newUser();
	const selfPay = vi.spyOn(user.userClient, 'transmit');
	const result = await new FeeSponsor.Client(user.userClient, { root: refusing.root }).sponsor(await harness.sendBlocks(user.userClient, recipient), { fallbackToSelfPay: true, selfPayCheck: false });
	expect(result.paidBy).toBe('self');
	expect(selfPay).toHaveBeenCalledTimes(1);
	expect(selfPay.mock.calls[0]?.[1]?.quotes).toBeUndefined();

	/* T35e: the check switched off, with the feeToken client of T35d */
	const bystander = await harness.newUser();
	const realResult = await bystander.userClient.transmit(await harness.sendBlocks(bystander.userClient, recipient, 1n));
	expect(realResult.publish).toBe(true);
	const feeTokenUser = await harness.newFunded();
	const feeTokenClient = clientWith(feeTokenUser, { feeToken: harness.base });
	const feeTokenSelfPay = vi.spyOn(feeTokenClient, 'transmit').mockResolvedValueOnce(realResult);
	await new FeeSponsor.Client(feeTokenClient, { root: refusing.root }).sponsor(await harness.sendBlocks(feeTokenClient, recipient), { fallbackToSelfPay: true, selfPayCheck: false });
	expect(feeTokenSelfPay).toHaveBeenCalledTimes(1);
}, 60_000);

test('T35f: a fee asked in another token only is checked in that token', async function() {
	const harness = await makeEnv();
	const recipient = newAccount();
	await using refusing = await refusingSponsor(harness);
	const other = await newToken(harness);

	/* Everything that pays a fee in the base token is done before the fee moves to the other token */
	const baseOnly = await harness.newUser();
	const withOther = await harness.newUser();
	await giveToken(harness, other, withOther.account, 10n);
	const baseOnlyBlocks = await harness.sendBlocks(baseOnly.userClient, recipient);
	const withOtherBlocks = await harness.sendBlocks(withOther.userClient, recipient);
	harness.env.fees.setAlternatives([{ amount: 3n, token: other }]);

	const before = await harness.ledgerState([baseOnly.account, recipient]);
	const selfPay = vi.spyOn(baseOnly.userClient, 'transmit');
	const error = await rejectionOf(new FeeSponsor.Client(baseOnly.userClient, { root: refusing.root }).sponsor(baseOnlyBlocks, { fallbackToSelfPay: true }));
	expect(Errors.Refused.isInstance(error)).toBe(true);
	expect(selfPay).toHaveBeenCalledTimes(0);
	expect(await harness.env.client.getPendingBlock(baseOnly.account)).toBeNull();
	expect(await harness.ledgerState([baseOnly.account, recipient])).toEqual(before);

	const result = await new FeeSponsor.Client(withOther.userClient, { root: refusing.root }).sponsor(withOtherBlocks, { fallbackToSelfPay: true });
	expect(result.paidBy).toBe('self');
	expect(await harness.env.client.getBalance(withOther.account, other)).toBe(7n);
}, 60_000);

test('T35g: a read of the check that fails, or no quotes at all, stops the fallback', async function() {
	const harness = await makeEnv();
	const recipient = newAccount();
	await using refusing = await refusingSponsor(harness);

	for (const failure of ['getBalance', 'getVoteQuotes', 'no-quotes'] as const) {
		const user = await harness.newUser();
		const client = new FeeSponsor.Client(user.userClient, { root: refusing.root });
		const blocks = await harness.sendBlocks(user.userClient, recipient);
		const selfPay = vi.spyOn(user.userClient, 'transmit');

		let spy;
		if (failure === 'getBalance') {
			spy = vi.spyOn(harness.env.client, 'getBalance').mockRejectedValueOnce(new Error('balance unavailable'));
		} else if (failure === 'getVoteQuotes') {
			spy = vi.spyOn(harness.env.client, 'getVoteQuotes').mockRejectedValueOnce(new Error('quotes unavailable'));
		} else {
			spy = vi.spyOn(harness.env.client, 'getVoteQuotes').mockResolvedValueOnce([]);
		}
		let error: unknown;
		let lookups: string[];
		try {
			({ value: error, hashes: lookups } = await lookupsDuring(harness, '', async function() {
				return(await rejectionOf(client.sponsor(blocks, { fallbackToSelfPay: true })));
			}));
		} finally {
			spy.mockRestore();
		}

		/* A failed read looks at the ledger once; no quotes at all does not */
		const submitted = blocks.map(function(block) {
			return(block.hash.toString());
		});
		expect({ failure, lookups }).toEqual({ failure, lookups: failure === 'no-quotes' ? [] : submitted });
		expect({ failure, refused: Errors.Refused.isInstance(error) }).toEqual({ failure, refused: true });
		expect(selfPay).toHaveBeenCalledTimes(0);
		expect(await harness.env.client.getPendingBlock(user.account)).toBeNull();
	}
}, 60_000);

test('T35h: an operation the check does not know stops the fallback', async function() {
	const harness = await makeEnv();
	await using refusing = await refusingSponsor(harness);

	const user = await harness.newUser();
	const receive = await (new KeetaNet.lib.Block.Builder({
		version: 2,
		network: harness.network,
		previous: KeetaNet.lib.Block.NO_PREVIOUS,
		account: user.account,
		signer: user.account,
		operations: [{ type: KeetaNet.lib.Block.OperationType.RECEIVE, amount: 1n, token: harness.base, from: newAccount() }]
	})).seal();
	const selfPay = vi.spyOn(user.userClient, 'transmit');
	/* The refusing sponsor asks no quotes, so a quote call would be the client's own */
	const quotes = vi.spyOn(harness.env.client, 'getVoteQuotes');

	let error: unknown;
	let quoteCalls: number;
	try {
		error = await rejectionOf(new FeeSponsor.Client(user.userClient, { root: refusing.root }).sponsor([receive], { fallbackToSelfPay: true }));
	} finally {
		quoteCalls = quotes.mock.calls.length;
		quotes.mockRestore();
	}
	expect(Errors.Refused.isInstance(error)).toBe(true);
	expect(selfPay).toHaveBeenCalledTimes(0);
	expect(quoteCalls).toBe(0);
}, 60_000);

test('T34: a logger that always throws changes no outcome', async function() {
	const harness = await makeEnv();
	harness.env.fees.setAmount(3n);
	const recipient = newAccount();
	await using refusing = await refusingSponsor(harness);

	function throwing(): void {
		throw(new Error('the logger fails'));
	}
	const logger = { log: throwing, debug: throwing, info: throwing, warn: throwing, error: throwing };

	/* The refusal with the fallback still publishes self-paid */
	const user = await harness.newUser();
	const client = new FeeSponsor.Client(user.userClient, { root: refusing.root, logger });
	const result = await client.sponsor(await harness.sendBlocks(user.userClient, recipient), { fallbackToSelfPay: true });
	expect(result.paidBy).toBe('self');

	/* A user who cannot pay still gets the refusal */
	const poor = await harness.newFunded(20n);
	const poorClient = harness.clientFor(poor);
	const error = await rejectionOf(new FeeSponsor.Client(poorClient, { root: refusing.root, logger }).sponsor(await harness.sendBlocks(poorClient, recipient, 20n), { fallbackToSelfPay: true }));
	expect(Errors.Refused.isInstance(error)).toBe(true);
	expect(await harness.env.client.getPendingBlock(poor)).toBeNull();
}, 60_000);

test('T36a: a lost answer without the fallback is found by the ledger lookup', async function() {
	const harness = await makeEnv();
	const payer = await harness.newFunded();
	const user = await harness.newUser();
	const recipient = newAccount();
	await using proxied = await proxiedSponsor(harness, payer, function() {
		/* The response to the client is never written */
	});

	const client = new FeeSponsor.Client(user.userClient, { root: proxied.root });
	const selfPay = vi.spyOn(user.userClient, 'transmit');
	const result = await client.sponsor(await harness.sendBlocks(user.userClient, recipient), { timeoutMs: 2_000 });
	expect(proxied.events).toEqual(['sponsor-answered:200']);
	expect(result.paidBy).toBe('sponsor');
	expect(result.feeAccount?.comparePublicKey(payer)).toBe(true);
	expect(selfPay).toHaveBeenCalledTimes(0);
}, 60_000);

test('T36b: published, then the connection breaks: the sponsored result', async function() {
	const harness = await makeEnv();
	const payer = await harness.newFunded();
	const user = await harness.newUser();
	const recipient = newAccount();
	await using proxied = await proxiedSponsor(harness, payer, function(_ignore_status, response) {
		response.socket?.destroy();
	});

	const client = new FeeSponsor.Client(user.userClient, { root: proxied.root });
	const result = await client.sponsor(await harness.sendBlocks(user.userClient, recipient));
	expect(proxied.events).toEqual(['sponsor-answered:200']);
	expect(result.paidBy).toBe('sponsor');
	expect(result.feeAccount?.comparePublicKey(payer)).toBe(true);
}, 60_000);

test('T36c: published, then a 500, or a 500 whose body stalls: the sponsored result', async function() {
	const harness = await makeEnv();
	const payer = await harness.newFunded();
	const recipient = newAccount();
	let stall = false;
	await using proxied = await proxiedSponsor(harness, payer, function(_ignore_status, response) {
		if (stall) {
			response.writeHead(500, { 'Content-Type': 'application/json' });
			response.write('{"ok":false,');
			return;
		}

		answer(response, 500, JSON.stringify({ ok: false, error: 'Internal Server Error' }));
	});

	for (const stalls of [false, true]) {
		stall = stalls;
		const user = await harness.newUser();
		const client = new FeeSponsor.Client(user.userClient, { root: proxied.root });
		const result = await client.sponsor(await harness.sendBlocks(user.userClient, recipient), { timeoutMs: stalls ? 2_000 : 30_000 });
		expect({ stalls, paidBy: result.paidBy }).toEqual({ stalls, paidBy: 'sponsor' });
		expect(result.feeAccount?.comparePublicKey(payer)).toBe(true);
	}
}, 60_000);

test('T36d: the ledger lookup gives no false success', async function() {
	const harness = await makeEnv();
	const recipient = newAccount();
	let mode: 'first-only' | 'two-staples' | 'lookup-fails' = 'first-only';
	let publisher: UserClient | undefined;
	let lookup: { mockRestore: () => void; } | undefined;
	const stubErrors: string[] = [];
	await using stub = await startStub(async function(body, response) {
		try {
			const parsed: unknown = JSON.parse(body);
			const encoded = typeof parsed === 'object' && parsed !== null && 'blocks' in parsed && Array.isArray(parsed.blocks) ? parsed.blocks : [];
			const blocks = encoded.map(function(entry: unknown) {
				return(new KeetaNet.lib.Block(String(entry)));
			});
			const [first, second] = blocks;
			if (publisher === undefined || first === undefined || second === undefined) {
				throw(new Error('internal error: nothing to publish'));
			}

			if (mode === 'first-only') {
				await publisher.transmit([first]);
			} else if (mode === 'two-staples') {
				/* Without fees, so no fee block of the account comes between the two */
				harness.env.fees.disable();
				try {
					await publisher.transmit([first]);
					await publisher.transmit([second]);
				} finally {
					harness.env.fees.enable();
				}
			} else {
				/* Published as one staple, but the client cannot read the ledger */
				await publisher.transmit([first, second]);
				lookup = vi.spyOn(harness.env.client, 'getVoteStaple').mockImplementation(async function() {
					throw(new Error('lookup unavailable'));
				});
			}
		} catch (error) {
			stubErrors.push(`${mode}: ${String(error)}`);
		}

		answer(response, 500, JSON.stringify({ ok: false, error: 'Internal Server Error' }));
	});
	const root = await harness.publishRoot({ stub: stubEntry(`${stub.url}/api/sponsor`) });

	for (const stubMode of ['first-only', 'two-staples', 'lookup-fails'] as const) {
		mode = stubMode;
		const user = await harness.newUser();
		publisher = harness.clientFor(user.account);
		const blocks = await chainedSends(harness, user.account, recipient, AMOUNT);
		const client = new FeeSponsor.Client(user.userClient, { root });
		const submitted: string[] = blocks.map(function(block) {
			return(block.hash.toString());
		});

		/* Every lookup of a submitted block during the call is counted, also the ones the stub makes fail */
		let error: unknown;
		let lookups: string[];
		try {
			({ value: error, hashes: lookups } = await lookupsDuring(harness, '', async function() {
				return(await rejectionOf(client.sponsor(blocks)));
			}));
		} finally {
			lookup?.mockRestore();
			lookup = undefined;
		}
		lookups = lookups.filter(function(hash) {
			return(submitted.includes(hash));
		});

		/* first-only: the first block is found, the second not; two staples: both found, they differ; failing lookup: the first read fails */
		const expectedLookups = { 'first-only': 2, 'two-staples': 2, 'lookup-fails': 1 }[stubMode];
		expect({ stubMode, lookups: lookups.length }).toEqual({ stubMode, lookups: expectedLookups });
		expect(stubErrors).toEqual([]);
		expect({ stubMode, isError: error instanceof Error }).toEqual({ stubMode, isError: true });
		expect({ stubMode, http500: String(error).includes('Unexpected answer from the fee sponsor (HTTP 500)') }).toEqual({ stubMode, http500: true });
		expect(String(error)).toContain('may be locked');
	}
}, 60_000);

/* Write a 200 whose body is announced longer than what is sent, then break the connection */
function breakBody(response: http.ServerResponse): void {
	response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '1000' });
	response.write('{"ok":true,');
	setTimeout(function() {
		response.socket?.destroy();
	}, 50);
}

test('T36e: published, then a 200 whose body breaks off: the sponsored result, found by one lookup', async function() {
	const harness = await makeEnv();
	const payer = await harness.newFunded();
	const recipient = newAccount();
	await using proxied = await proxiedSponsor(harness, payer, function(_ignore_status, response) {
		breakBody(response);
	});

	for (const fallbackToSelfPay of [false, true]) {
		const user = await harness.newUser();
		const client = new FeeSponsor.Client(user.userClient, { root: proxied.root });
		const blocks = await harness.sendBlocks(user.userClient, recipient);
		const selfPay = vi.spyOn(user.userClient, 'transmit');

		const { value: result, lookups } = await lookupsDuring(harness, blocks[0]?.hash.toString() ?? '', async function() {
			return(await client.sponsor(blocks, { fallbackToSelfPay }));
		});
		expect({ fallbackToSelfPay, paidBy: result.paidBy, lookups }).toEqual({ fallbackToSelfPay, paidBy: 'sponsor', lookups: 1 });
		expect(result.feeAccount?.comparePublicKey(payer)).toBe(true);
		expect(selfPay).toHaveBeenCalledTimes(0);
	}
	expect(proxied.events).toEqual(['sponsor-answered:200', 'sponsor-answered:200']);
}, 60_000);

test('T36f: a 200 whose body breaks off, nothing published: an unknown outcome after one lookup', async function() {
	const harness = await makeEnv();
	const recipient = newAccount();
	await using stub = await startStub(async function(_ignore_body, response) {
		breakBody(response);
	});
	const root = await harness.publishRoot({ stub: stubEntry(`${stub.url}/api/sponsor`) });

	for (const fallbackToSelfPay of [false, true]) {
		const user = await harness.newUser();
		const client = new FeeSponsor.Client(user.userClient, { root });
		const blocks = await harness.sendBlocks(user.userClient, recipient);
		const selfPay = vi.spyOn(user.userClient, 'transmit');

		const { value: error, lookups } = await lookupsDuring(harness, blocks[0]?.hash.toString() ?? '', async function() {
			return(await rejectionOf(client.sponsor(blocks, { fallbackToSelfPay })));
		});
		expect({ fallbackToSelfPay, unknown: error instanceof KeetaFeeSponsorAnchorOutcomeUnknownError, lookups }).toEqual({ fallbackToSelfPay, unknown: true, lookups: 1 });
		expect(selfPay).toHaveBeenCalledTimes(0);
		expect(await harness.env.client.getPendingBlock(user.account)).toBeNull();
	}
}, 60_000);

test('T36g: a complete but malformed 200 stays an unexpected answer, without a lookup', async function() {
	const harness = await makeEnv();
	const payer = await harness.newFunded();
	const user = await harness.newUser();
	const recipient = newAccount();
	await using proxied = await proxiedSponsor(harness, payer, function(_ignore_status, response) {
		answer(response, 200, '{"ok":true,');
	});

	const client = new FeeSponsor.Client(user.userClient, { root: proxied.root });
	const blocks = await harness.sendBlocks(user.userClient, recipient);
	const { value: error, lookups } = await lookupsDuring(harness, blocks[0]?.hash.toString() ?? '', async function() {
		return(await rejectionOf(client.sponsor(blocks)));
	});
	expect(proxied.events).toEqual(['sponsor-answered:200']);
	expect(String(error)).toContain('Unexpected answer from the fee sponsor (HTTP 200)');
	expect(lookups).toBe(0);
}, 60_000);

test('T38: options changed during a request do not change it', async function() {
	const harness = await makeEnv();
	harness.env.fees.setAmount(3n);
	const recipient = newAccount();
	const payer = await harness.newFunded();
	let entered = deferred();
	let gate = deferred<boolean>();
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(harness.serverConfig([payer], {
		isSponsored: async function() {
			entered.resolve();
			return(await gate.promise);
		}
	}));
	await server.start();
	const root = await harness.publishRoot({ bank: await server.serviceMetadata() });

	/* The options a call starts with, and what is changed in that same object while the call waits */
	const cases: { start: KeetaFeeSponsorAnchorSponsorOptions; change: KeetaFeeSponsorAnchorSponsorOptions; }[] = [
		{ start: {}, change: { fallbackToSelfPay: true, selfPayCheck: false }},
		{ start: { fallbackToSelfPay: true }, change: { selfPayCheck: false }}
	];

	for (const [index, testCase] of cases.entries()) {
		entered = deferred();
		gate = deferred<boolean>();
		const user = await harness.newFunded(20n);
		const userClient = harness.clientFor(user);
		const blocks = await harness.sendBlocks(userClient, recipient, 20n);
		const before = await harness.balance(user);
		const selfPay = vi.spyOn(userClient, 'transmit');

		const options: KeetaFeeSponsorAnchorSponsorOptions = { ...testCase.start };
		const call = rejectionOf(new FeeSponsor.Client(userClient, { root }).sponsor(blocks, options));
		try {
			await within(entered.promise, 30_000, 'the policy to be entered');
			Object.assign(options, testCase.change);
		} finally {
			gate.resolve(false);
		}
		const error = await call;

		expect({ index, refused: Errors.Refused.isInstance(error) }).toEqual({ index, refused: true });
		expect(selfPay).toHaveBeenCalledTimes(0);
		expect(await harness.env.client.getPendingBlock(user)).toBeNull();
		expect(await harness.balance(user)).toBe(before);
	}
}, 60_000);
