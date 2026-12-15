import { expect, test, vi } from 'vitest';
import * as http from 'node:http';
import { FeeSponsor, KeetaNet } from '../../client/index.js';
import { createNodeAndClient, setResolverInfo } from '../../lib/utils/tests/node.js';
import { KeetaAnchorCertificateRequiredError } from '../../lib/error.js';
import Resolver from '../../lib/resolver.js';
import type { ServiceMetadata } from '../../lib/resolver.ts';
import type { KeetaAnchorFeeSponsorServerConfig } from './server.js';
import { KeetaNetFeeSponsorAnchorHTTPServer } from './server.js';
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

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	try {
		const result = await promise;
		return({ unexpectedResult: result });
	} catch (error) {
		return(error);
	}
}

test('T7: end to end through the resolver, with a builder', async function() {
	const harness = await makeEnv();
	const payer = await harness.newFunded();
	const user = await harness.newUser();
	const recipient = newAccount();
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(harness.serverConfig([payer]));
	await server.start();
	const root = await harness.publishRoot({ bank: await server.serviceMetadata() });

	const client = new FeeSponsor.Client(user.userClient, { root });
	const builder = user.userClient.initBuilder();
	builder.send(recipient, AMOUNT, harness.base);

	const before = await harness.ledgerState([user.account, payer, recipient]);
	const result = await client.sponsor(builder);

	expect(result.paidBy).toBe('sponsor');
	expect(result.feeAccount?.comparePublicKey(payer)).toBe(true);
	const staple = await harness.env.client.getVoteStaple(result.blocks[0]?.hash ?? '');
	expect(result.blocksHash).toBe(staple?.blocksHash.toString());

	const after = await harness.ledgerState([user.account, payer, recipient]);
	expect(after[0]?.balance).toBe((before[0]?.balance ?? 0n) - AMOUNT);
	expect(after[1]?.balance).toBe((before[1]?.balance ?? 0n) - 1n);
	expect(after[2]?.balance).toBe((before[2]?.balance ?? 0n) + AMOUNT);
}, 60_000);

test('T12: with a list of blocks that the caller empties right after the call', async function() {
	const harness = await makeEnv();
	const payer = await harness.newFunded();
	const user = await harness.newUser();
	const recipient = newAccount();
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(harness.serverConfig([payer]));
	await server.start();
	const root = await harness.publishRoot({ bank: await server.serviceMetadata() });

	const client = new FeeSponsor.Client(user.userClient, { root });
	const blocks = await harness.sendBlocks(user.userClient, recipient);
	const submittedHashes = blocks.map(function(block) {
		return(block.hash.toString());
	});

	const before = await harness.ledgerState([user.account, payer, recipient]);
	const pending = client.sponsor(blocks);
	blocks.splice(0);
	const result = await pending;

	expect(result.paidBy).toBe('sponsor');
	expect(result.feeAccount?.comparePublicKey(payer)).toBe(true);
	expect(result.blocks.map(function(block) {
		return(block.hash.toString());
	})).toEqual(submittedHashes);
	expect(result.blocks.some(function(block) {
		return(block.purpose === KeetaNet.lib.Block.Purpose.FEE);
	})).toBe(false);
	const staple = await harness.env.client.getVoteStaple(submittedHashes[0] ?? '');
	expect(result.blocksHash).toBe(staple?.blocksHash.toString());

	const after = await harness.ledgerState([user.account, payer, recipient]);
	expect(after[0]?.balance).toBe((before[0]?.balance ?? 0n) - AMOUNT);
	expect(after[1]?.balance).toBe((before[1]?.balance ?? 0n) - 1n);
	expect(after[2]?.balance).toBe((before[2]?.balance ?? 0n) + AMOUNT);
}, 60_000);

test('T13: a refusal without the fallback rejects with the refusal and publishes nothing', async function() {
	const harness = await makeEnv();
	const payer = await harness.newFunded();
	const user = await harness.newUser();
	const recipient = newAccount();
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(harness.serverConfig([payer], {
		isSponsored: async function() {
			return(false);
		}
	}));
	await server.start();
	const root = await harness.publishRoot({ bank: await server.serviceMetadata() });

	const client = new FeeSponsor.Client(user.userClient, { root });
	const blocks = await harness.sendBlocks(user.userClient, recipient);
	const before = await harness.ledgerState([user.account, payer, recipient]);
	const selfPay = vi.spyOn(user.userClient, 'transmit');

	const error = await rejectionOf(client.sponsor(blocks));
	expect(Errors.Refused.isInstance(error)).toBe(true);
	expect(error).toMatchObject({ reason: 'not-sponsored' });

	expect(selfPay).toHaveBeenCalledTimes(0);
	expect(await harness.ledgerState([user.account, payer, recipient])).toEqual(before);
	expect(await harness.env.client.getPendingBlock(user.account)).toBeNull();
}, 60_000);

test('T14: after a refusal, for either reason, the fallback publishes the same blocks self-paid', async function() {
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

	const expectedReasons: { [providerID: string]: string; } = {
		'not-sponsored': 'not-sponsored',
		'over-budget': 'fee-over-budget'
	};

	for (const providerID of ['not-sponsored', 'over-budget']) {
		const user = await harness.newUser();
		const client = new FeeSponsor.Client(user.userClient, { root });
		const blocks = await harness.sendBlocks(user.userClient, recipient);
		const before = await harness.ledgerState([user.account, payerA, payerB, recipient]);

		/* No lock on the account at the moment the self-paid publish starts */
		const realTransmit = user.userClient.transmit.bind(user.userClient);
		const pendingAtSelfPay: unknown[] = [];
		const selfPay = vi.spyOn(user.userClient, 'transmit').mockImplementation(async function(transmitBlocks, options) {
			pendingAtSelfPay.push(await harness.env.client.getPendingBlock(user.account));
			return(await realTransmit(transmitBlocks, options));
		});

		const answers = recordSponsorAnswers(Object.values(sponsorURLs));
		let result: Awaited<ReturnType<typeof client.sponsor>>;
		try {
			result = await client.sponsor(blocks, { providerID, fallbackToSelfPay: true });
		} finally {
			answers.stop();
		}

		/* Only the chosen provider was asked, once, and it refused for its own reason */
		expect(answers.list).toEqual([{ url: sponsorURLs[providerID], status: 403, reason: expectedReasons[providerID] }]);
		expect(selfPay).toHaveBeenCalledTimes(1);
		expect(pendingAtSelfPay).toEqual([null]);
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

test('T15a: a sponsor that does not answer in time and publishes nothing', async function() {
	const harness = await makeEnv();
	const payer = await harness.newFunded();
	const recipient = newAccount();

	function slowSponsor(): { gate: Deferred<boolean>; returned: Deferred<void>; server: KeetaNetFeeSponsorAnchorHTTPServer; } {
		const gate = deferred<boolean>();
		const returned = deferred();
		const server = new KeetaNetFeeSponsorAnchorHTTPServer(harness.serverConfig([payer], {
			isSponsored: async function() {
				const allowed = await gate.promise;
				returned.resolve();
				return(allowed);
			}
		}));
		return({ gate, returned, server });
	}

	const first = slowSponsor();
	const second = slowSponsor();
	await using firstServer = first.server;
	await using secondServer = second.server;
	await firstServer.start();
	await secondServer.start();
	const root = await harness.publishRoot({
		first: await firstServer.serviceMetadata(),
		second: await secondServer.serviceMetadata()
	});

	/* Without the fallback: the outcome is unknown, and nothing happens */
	const userA = await harness.newUser();
	const clientA = new FeeSponsor.Client(userA.userClient, { root });
	const blocksA = await harness.sendBlocks(userA.userClient, recipient);
	const beforeA = await harness.ledgerState([userA.account, payer, recipient]);
	const selfPayA = vi.spyOn(userA.userClient, 'transmit');

	/* The policy is released whatever happens, and the server is awaited before the checks */
	let error: unknown;
	try {
		error = await rejectionOf(clientA.sponsor(blocksA, { providerID: 'first', timeoutMs: 500 }));
	} finally {
		first.gate.resolve(false);
	}
	await within(first.returned.promise, 30_000, 'the first policy to return');
	await firstServer.stop();

	expect(error).toBeInstanceOf(KeetaFeeSponsorAnchorOutcomeUnknownError);
	expect(selfPayA).toHaveBeenCalledTimes(0);
	expect(await harness.ledgerState([userA.account, payer, recipient])).toEqual(beforeA);
	expect(await harness.env.client.getPendingBlock(userA.account)).toBeNull();

	/* With the fallback: the user publishes the same blocks self-paid */
	const userB = await harness.newUser();
	const clientB = new FeeSponsor.Client(userB.userClient, { root });
	const blocksB = await harness.sendBlocks(userB.userClient, recipient);
	const beforeB = await harness.ledgerState([userB.account, payer, recipient]);

	let result: Awaited<ReturnType<typeof clientB.sponsor>>;
	try {
		result = await clientB.sponsor(blocksB, { providerID: 'second', timeoutMs: 500, fallbackToSelfPay: true });
	} finally {
		second.gate.resolve(false);
	}
	await within(second.returned.promise, 30_000, 'the second policy to return');
	await secondServer.stop();

	expect(result.paidBy).toBe('self');
	expect(result.feeAccount?.comparePublicKey(userB.account)).toBe(true);
	expect(await harness.env.client.getPendingBlock(userB.account)).toBeNull();

	const afterB = await harness.ledgerState([userB.account, payer, recipient]);
	expect(afterB[0]?.balance).toBe((beforeB[0]?.balance ?? 0n) - AMOUNT - 1n);
	expect(afterB[1]).toEqual(beforeB[1]);
	expect(afterB[2]?.balance).toBe((beforeB[2]?.balance ?? 0n) + AMOUNT);
}, 60_000);

test('T15b: a lost answer after the sponsor published is found by the fallback', async function() {
	const harness = await makeEnv();
	const payer = await harness.newFunded();
	const user = await harness.newUser();
	const recipient = newAccount();
	const events: string[] = [];

	/* A proxy that forwards to the sponsor, waits for its answer, and never answers the client */
	let sponsorPort = 0;
	await using proxy = await startStub(async function(body) {
		const forwarded = await fetch(`http://localhost:${sponsorPort}/api/sponsor`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body
		});
		await forwarded.text();
		events.push(`sponsor-answered:${forwarded.status}`);
		/* The response to the client is never written */
	});

	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(harness.serverConfig([payer], { url: proxy.url }));
	await server.start();
	sponsorPort = server.port;
	const root = await harness.publishRoot({ proxied: await server.serviceMetadata() });

	const client = new FeeSponsor.Client(user.userClient, { root });
	const blocks = await harness.sendBlocks(user.userClient, recipient);
	const before = await harness.ledgerState([user.account, payer, recipient]);

	const realTransmit = user.userClient.transmit.bind(user.userClient);
	vi.spyOn(user.userClient, 'transmit').mockImplementation(async function(transmitBlocks, options) {
		events.push('self-transmit');
		return(await realTransmit(transmitBlocks, options));
	});

	const result = await client.sponsor(blocks, { timeoutMs: 2_000, fallbackToSelfPay: true });

	/* The client gave up only after the sponsor had answered the proxy */
	expect(events).toEqual(['sponsor-answered:200', 'self-transmit']);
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

	type StubMode = 'refusal-500' | 'unknown-reason' | 'certificate' | 'malformed' | 'not-ok' | 'redirect' |
		'refusal-published-true' | 'refusal-without-published' | 'constructor-name' | 'bad-fee-account' | 'stalled-500';
	let mode: StubMode = 'refusal-500';
	let stubHits = 0;
	const refusalBody = new Errors.Refused({ reason: 'not-sponsored' }).asErrorResponse('application/json').error;
	const refusalJSON: unknown = JSON.parse(refusalBody);
	if (typeof refusalJSON !== 'object' || refusalJSON === null) {
		throw(new Error('internal error: refusal body is not an object'));
	}
	await using stub = await startStub(async function(_ignore_body, response) {
		stubHits++;
		switch (mode) {
			case 'refusal-published-true':
				answer(response, 403, JSON.stringify({ ...refusalJSON, published: true }));
				return;
			case 'refusal-without-published':
				answer(response, 403, JSON.stringify({ ...refusalJSON, published: undefined }));
				return;
			case 'constructor-name':
				/* Would select an inherited property of the shared error class lookup */
				answer(response, 403, JSON.stringify({
					...refusalJSON,
					name: 'constructor',
					KeetaFeeSponsorAnchorRefusedErrorObjectTypeID: 'fa9ff5c8-27e2-48df-817d-c9e3dc72d215'
				}));
				return;
			case 'bad-fee-account':
				answer(response, 200, JSON.stringify({ ok: true, published: true, blocksHash: 'AA', feeAccount: 'not-an-account' }));
				return;
			case 'stalled-500':
				/* The status line and part of the body arrive; the rest never does */
				response.writeHead(500, { 'Content-Type': 'application/json' });
				response.write('{"ok":false,');
				return;
			case 'refusal-500':
				answer(response, 500, refusalBody);
				return;
			case 'unknown-reason':
				answer(response, 403, JSON.stringify({ ok: false, retryable: false, error: 'refused', name: 'KeetaFeeSponsorAnchorRefusedError', reason: 'because', published: false }));
				return;
			case 'certificate':
				answer(response, 403, new KeetaAnchorCertificateRequiredError({ acceptedIssuers: [], kind: 'untrusted' }).asErrorResponse('application/json').error);
				return;
			case 'malformed':
				answer(response, 403, '{');
				return;
			case 'not-ok':
				answer(response, 200, JSON.stringify({ ok: false, published: true, blocksHash: 'AA', feeAccount: null }));
				return;
			case 'redirect':
				answer(response, 302, '', { 'Location': `${redirectTarget.url}/api/sponsor` });
				return;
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
	const clientWithoutProvider = new FeeSponsor.Client(user.userClient, { root: emptyRoot });
	const blocks = await harness.sendBlocks(user.userClient, recipient);
	const blocksOfOther = await harness.sendBlocks(other.userClient, recipient);
	const before = await harness.ledgerState([user.account, other.account, recipient]);
	const selfPay = vi.spyOn(user.userClient, 'transmit');

	const outcomes: { [name: string]: unknown; } = {};
	const stubModes = [
		'refusal-500', 'unknown-reason', 'certificate', 'malformed', 'not-ok', 'redirect',
		'refusal-published-true', 'refusal-without-published', 'constructor-name', 'bad-fee-account', 'stalled-500'
	] as const;
	for (const stubMode of stubModes) {
		mode = stubMode;
		const timeoutMs = stubMode === 'stalled-500' ? 500 : 30_000;
		outcomes[stubMode] = await rejectionOf(client.sponsor(blocks, { providerID: 'stub', fallbackToSelfPay: true, timeoutMs }));
	}
	outcomes['closed-port'] = await rejectionOf(client.sponsor(blocks, { providerID: 'closed', fallbackToSelfPay: true }));
	outcomes['no-provider'] = await rejectionOf(clientWithoutProvider.sponsor(blocks, { fallbackToSelfPay: true }));
	outcomes['not-required'] = await rejectionOf(client.sponsor(blocks, { providerID: 'optional', fallbackToSelfPay: true }));
	outcomes['other-account'] = await rejectionOf(client.sponsor(blocksOfOther, { providerID: 'stub', fallbackToSelfPay: true }));

	for (const [name, outcome] of Object.entries(outcomes)) {
		expect({ name, isError: outcome instanceof Error }).toEqual({ name, isError: true });
		expect({ name, refusal: Errors.Refused.isInstance(outcome) }).toEqual({ name, refusal: false });
	}
	expect(stubHits).toBe(stubModes.length);
	expect(String(outcomes['refusal-500'])).toContain('Unexpected answer from the fee sponsor (HTTP 500)');
	/* A server error may come after the votes: the caller is told how to check and recover */
	expect(String(outcomes['refusal-500'])).toContain('The blocks may have been published, or the account may be locked. Check with getVoteStaple(blockHash)');
	expect(String(outcomes['stalled-500'])).toContain('userClient.recover(true)');
	expect(String(outcomes['unknown-reason'])).not.toContain('may be locked');
	expect(String(outcomes['unknown-reason'])).toContain('Unexpected answer from the fee sponsor (HTTP 403)');
	expect(outcomes['certificate']).toBeInstanceOf(KeetaAnchorCertificateRequiredError);
	expect(String(outcomes['malformed'])).toContain('Unexpected answer from the fee sponsor (HTTP 403)');
	expect(String(outcomes['not-ok'])).toContain('Unexpected answer from the fee sponsor (HTTP 200)');
	expect(outcomes['redirect']).toBeInstanceOf(TypeError);
	expect(redirectTargetHits).toBe(0);
	expect(String(outcomes['refusal-published-true'])).toContain('Unexpected answer from the fee sponsor (HTTP 403)');
	expect(String(outcomes['refusal-without-published'])).toContain('Unexpected answer from the fee sponsor (HTTP 403)');
	expect(String(outcomes['constructor-name'])).toContain('Unexpected answer from the fee sponsor (HTTP 403)');
	expect(String(outcomes['bad-fee-account'])).toContain('Unexpected answer from the fee sponsor (HTTP 200): feeAccount is not an account');
	expect(String(outcomes['stalled-500'])).toContain('Unexpected answer from the fee sponsor (HTTP 500): its body did not arrive in time');
	expect(outcomes['stalled-500']).not.toBeInstanceOf(KeetaFeeSponsorAnchorOutcomeUnknownError);

	/* The refusal class itself refuses a body that does not say "not published" */
	await expect(Errors.Refused.fromJSON({ ...refusalJSON, published: true })).rejects.toThrow('published must be false');
	expect(Errors.Refused.isInstance(await Errors.Refused.fromJSON(refusalJSON))).toBe(true);
	expect(outcomes['closed-port']).toBeInstanceOf(TypeError);
	expect(String(outcomes['no-provider'])).toContain('No fee sponsor found');
	expect(String(outcomes['not-required'])).toContain('must require keeta-account authentication');
	expect(String(outcomes['other-account'])).toContain('does not belong to the account of this client');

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
	const payer = await harness.newFunded();
	const user = await harness.newUser();
	const recipient = newAccount();
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(harness.serverConfig([payer], {
		isSponsored: async function() {
			return(false);
		}
	}));
	await server.start();
	const root = await harness.publishRoot({ bank: await server.serviceMetadata() });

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
