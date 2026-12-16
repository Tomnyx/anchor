import { expect, test, vi } from 'vitest';
import * as http from 'node:http';
import type { TokenAddress } from '@keetanetwork/keetanet-client/lib/account.js';
import { KeetaNet } from '../../client/index.js';
import { createNodeAndClient } from '../../lib/utils/tests/node.js';
import { buildCert, buildChain } from '../../lib/utils/tests/certificates.js';
import { signRequest } from '../../lib/http-server/request-signing.js';
import { SignData } from '../../lib/utils/signing.js';
import { Buffer } from '../../lib/utils/buffer.js';
import { KeetaAnchorUserError } from '../../lib/error.js';
import type { HTTPSignedField } from '../../lib/http-server/common.js';
import type { Logger } from '../../lib/log/index.ts';
import type { KeetaAnchorFeeSponsorServerConfig, KeetaFeeSponsorAnchorPublishRecord } from './server.js';
import { KeetaNetFeeSponsorAnchorHTTPServer, quotedFeesFitBudgets } from './server.js';
import { Errors, getFeeSponsorSponsorSignable } from './common.js';

type Account = ReturnType<typeof KeetaNet.lib.Account.fromSeed>;
type Block = InstanceType<typeof KeetaNet.lib.Block>;
type UserClient = InstanceType<typeof KeetaNet.UserClient>;
type PolicyInput = Parameters<KeetaAnchorFeeSponsorServerConfig['feeSponsor']['isSponsored']>[0];

const AMOUNT = 10n;
const INTERNAL_ERROR_BODY = { ok: false, error: 'Internal Server Error' };

function newAccount(): Account {
	return(KeetaNet.lib.Account.fromSeed(KeetaNet.lib.Account.generateRandomSeed(), 0));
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

function encodeBlocks(blocks: Block[]): string[] {
	return(blocks.map(function(block) {
		return(Buffer.from(block.toBytes()).toString('base64'));
	}));
}

function hashesOf(snapshot: string[]): string[] {
	return(snapshot.map(function(entry) {
		return(new KeetaNet.lib.Block(entry).hash.toString());
	}));
}

async function makeEnv(options: { fee?: bigint } = {}) {
	const first = newAccount();
	const env = await createNodeAndClient(first);
	const network = env.userClient.network;
	const networkAlias = env.userClient.config.networkAlias;
	const base = env.userClient.baseToken;
	if (options.fee !== undefined) {
		env.fees.setAmount(options.fee);
	}

	function clientFor(account: Account): UserClient {
		return(new KeetaNet.UserClient({
			client: env.client,
			network,
			networkAlias,
			signer: account,
			usePublishAid: false
		}));
	}

	async function newUser(funds = 1000n): Promise<{ account: Account; userClient: UserClient; }> {
		const account = newAccount();
		await env.give(account, funds);
		return({ account, userClient: clientFor(account) });
	}

	async function newPayer(funds = 1000n): Promise<Account> {
		const account = newAccount();
		if (funds > 0n) {
			await env.give(account, funds);
		}
		return(account);
	}

	async function balance(account: Account): Promise<bigint> {
		return(await env.client.getBalance(account, base));
	}

	/* Balance and head of each account, to show that nothing was published */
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

	async function sendSnapshot(userClient: UserClient, to: Account, amount: bigint = AMOUNT): Promise<string[]> {
		const builder = userClient.initBuilder();
		builder.send(to, amount, base);
		return(encodeBlocks((await builder.computeBlocks()).blocks));
	}

	const transmitSpy = vi.spyOn(env.client, 'transmit');

	return({
		env,
		network,
		networkAlias,
		base,
		clientConfig: { client: env.client, network, networkAlias },
		clientFor,
		newUser,
		newPayer,
		balance,
		ledgerState,
		sendSnapshot,
		transmitSpy
	});
}

type SponsorEnv = Awaited<ReturnType<typeof makeEnv>>;

interface SponsorConfigOptions {
	payers: Account[];
	isSponsored?: (input: PolicyInput) => Promise<boolean>;
	budget?: bigint;
	feeTokenBudgets?: Map<TokenAddress, bigint>;
	maxBlocks?: number;
	metadataSigner?: Account;
}

function sponsorConfig(harness: SponsorEnv, options: SponsorConfigOptions): { config: KeetaAnchorFeeSponsorServerConfig; policyCalls: { account: string; blockCount: number; }[]; } {
	const policyCalls: { account: string; blockCount: number; }[] = [];
	const policy = options.isSponsored ?? async function() {
		return(true);
	};

	const config: KeetaAnchorFeeSponsorServerConfig = {
		client: harness.clientConfig,
		feeSponsor: {
			payers: options.payers,
			feeTokenBudgets: options.feeTokenBudgets ?? new Map([[harness.base, options.budget ?? 5n]]),
			isSponsored: async function(input) {
				policyCalls.push({ account: input.account.publicKeyString.get(), blockCount: input.blocks.length });
				return(await policy(input));
			}
		}
	};

	if (options.maxBlocks !== undefined) {
		config.feeSponsor.maxBlocks = options.maxBlocks;
	}

	if (options.metadataSigner !== undefined) {
		config.metadataSigner = options.metadataSigner;
	}

	return({ config, policyCalls });
}

function sponsorURL(server: KeetaNetFeeSponsorAnchorHTTPServer): URL {
	return(new URL('/api/sponsor', server.url));
}

async function signedBody(url: URL, signer: Account, blocks: string[], account: Account = signer, blockHashes: string[] = hashesOf(blocks)): Promise<{ account: string; blocks: string[]; signed: HTTPSignedField; }> {
	const body = { account: account.publicKeyString.get(), blocks };
	const signed = await signRequest(signer.assertAccount(), { method: 'POST', url, body }, getFeeSponsorSponsorSignable({ account, blockHashes }));
	return({ ...body, signed });
}

async function post(url: URL, payload: unknown, contentType = 'application/json'): Promise<{ status: number; json: unknown; text: string; }> {
	const response = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': contentType },
		body: typeof payload === 'string' ? payload : JSON.stringify(payload)
	});
	const text = await response.text();
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		json = undefined;
	}

	return({ status: response.status, json, text });
}

async function sponsorRequest(server: KeetaNetFeeSponsorAnchorHTTPServer, signer: Account, blocks: string[]): Promise<{ status: number; json: unknown; text: string; }> {
	const url = sponsorURL(server);
	return(await post(url, await signedBody(url, signer, blocks)));
}

function expectFieldError(response: { status: number; json: unknown; }, path: string): void {
	expect(response.status).toBe(400);
	expect(response.json).toMatchObject({
		ok: false,
		name: 'KeetaAnchorUserValidationError',
		data: { fields: [{ path }] }
	});
}

function expectUserError(response: { status: number; json: unknown; }, message: string | RegExp): void {
	expect(response.status).toBe(400);
	expect(response.json).toMatchObject({ ok: false });
	const error = typeof response.json === 'object' && response.json !== null && 'error' in response.json ? response.json.error : undefined;
	expect(error).toMatch(message);
}

function expectInternalError(response: { status: number; json: unknown; }): void {
	expect(response.status).toBe(500);
	expect(response.json).toEqual(INTERNAL_ERROR_BODY);
}

/* The typed "not published" answer of a sponsor that cannot handle the request */
function expectUnavailable(response: { status: number; json: unknown; }, reason: string): void {
	expect(response.status).toBe(503);
	expect(response.json).toMatchObject({ ok: false, name: 'KeetaFeeSponsorAnchorUnavailableError', reason, published: false, retryable: true });
}

async function buildBlock(harness: SponsorEnv, input: {
	account: Account;
	signer?: Account;
	previous?: string;
	network?: bigint;
	purpose?: typeof KeetaNet.lib.Block.Purpose.FEE;
	to: Account;
	amount?: bigint;
}): Promise<Block> {
	const builder = new KeetaNet.lib.Block.Builder({
		version: 2,
		network: input.network ?? harness.network,
		previous: input.previous ?? KeetaNet.lib.Block.NO_PREVIOUS,
		account: input.account,
		signer: input.signer ?? input.account,
		operations: [{ type: KeetaNet.lib.Block.OperationType.SEND, to: input.to, token: harness.base, amount: input.amount ?? AMOUNT }]
	});
	if (input.purpose !== undefined) {
		builder.purpose = input.purpose;
	}

	return(await builder.seal());
}

/* A logger that keeps the lines of the fee sponsor server, each as one string */
function recordingLogger(): { logger: Logger; lines: (level?: string) => string[]; } {
	const recorded: { level: string; line: string; }[] = [];
	function line(level: string) {
		return(function(...args: unknown[]): void {
			if (args[0] === 'KeetaFeeSponsorAnchorHTTPServer') {
				recorded.push({ level, line: args.slice(1).map(function(arg) {
					return(String(arg));
				}).join(' ') });
			}
		});
	}

	return({
		logger: { log: line('log'), debug: line('debug'), info: line('info'), warn: line('warn'), error: line('error') },
		lines: function(level) {
			return(recorded.filter(function(entry) {
				return(level === undefined || entry.level === level);
			}).map(function(entry) {
				return(entry.line);
			}));
		}
	});
}

/* Let pending promise callbacks and timers that are due run */
async function settle(): Promise<void> {
	for (let round = 0; round < 5; round++) {
		await new Promise<void>(function(resolve) {
			setImmediate(resolve);
		});
	}
}

async function sleep(ms: number): Promise<void> {
	await new Promise<void>(function(resolve) {
		setTimeout(resolve, ms);
	});
}

/* A second fee token, made with fees switched off; the first account of the network holds its supply */
async function newToken(harness: SponsorEnv): Promise<TokenAddress> {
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

/* Hand out some of a token made by newToken, with fees switched off */
async function giveToken(harness: SponsorEnv, token: TokenAddress, to: Account, amount: bigint): Promise<void> {
	harness.env.fees.disable();
	try {
		await harness.env.userClient.send(to, amount, token);
	} finally {
		harness.env.fees.enable();
	}
}

/*
 * Watch the fee block builder, which the payers' clients share with every
 * other client: the budgets of each call, as [token key, amount] pairs.
 * Restore it at the end of the test.
 */
function spyOnFeeBlockBuilder(harness: SponsorEnv): { budgets: () => [string, bigint][][]; restore: () => void; } {
	// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
	const prototype = Object.getPrototypeOf(harness.env.userClient.initBuilder()) as ReturnType<UserClient['initBuilder']>;
	const spy = vi.spyOn(prototype, 'computeFeeBlock');

	return({
		budgets: function() {
			return(spy.mock.calls.map(function(call) {
				return([...(call[1]?.feeTokenBudgets ?? new Map<TokenAddress, bigint>())].map(function([token, amount]): [string, bigint] {
					return([token.publicKeyString.get(), amount]);
				}));
			}));
		},
		restore: function() {
			spy.mockRestore();
		}
	});
}

test('T1: a sponsored request is published with a fee block of a payer, for one block and for two chained blocks', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	const before = await harness.ledgerState([user.account, payer, recipient]);
	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const response = await sponsorRequest(server, user.account, snapshot);

	expect(response.status).toBe(200);
	expect(response.json).toMatchObject({ ok: true, published: true, feeAccount: payer.publicKeyString.get() });
	const staple = await harness.env.client.getVoteStaple(hashesOf(snapshot)[0] ?? '');
	expect(staple).not.toBeNull();
	expect(response.json).toMatchObject({ blocksHash: staple?.blocksHash.toString() });

	const middle = await harness.ledgerState([user.account, payer, recipient]);
	expect(middle[0]?.balance).toBe((before[0]?.balance ?? 0n) - AMOUNT);
	expect(middle[1]?.balance).toBe((before[1]?.balance ?? 0n) - 1n);
	expect(middle[2]?.balance).toBe((before[2]?.balance ?? 0n) + AMOUNT);

	/* Two chained blocks in one request */
	const firstBlock = await buildBlock(harness, { account: user.account, previous: hashesOf(snapshot)[0] ?? '', to: recipient });
	const secondBlock = await buildBlock(harness, { account: user.account, previous: firstBlock.hash.toString(), to: recipient, amount: 2n * AMOUNT });
	const chained = encodeBlocks([firstBlock, secondBlock]);
	const chainedResponse = await sponsorRequest(server, user.account, chained);

	expect(chainedResponse.status).toBe(200);
	expect(chainedResponse.json).toMatchObject({ ok: true, published: true, feeAccount: payer.publicKeyString.get() });
	const chainedStaple = await harness.env.client.getVoteStaple(firstBlock.hash);
	expect(chainedResponse.json).toMatchObject({ blocksHash: chainedStaple?.blocksHash.toString() });

	const after = await harness.ledgerState([user.account, payer, recipient]);
	expect(after[0]?.balance).toBe((middle[0]?.balance ?? 0n) - 3n * AMOUNT);
	expect(after[1]?.balance).toBe((middle[1]?.balance ?? 0n) - 1n);
	expect(after[2]?.balance).toBe((middle[2]?.balance ?? 0n) + 3n * AMOUNT);
}, 60_000);

test('T2: a request the policy does not sponsor is refused before any vote', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config, policyCalls } = sponsorConfig(harness, {
		payers: [payer],
		isSponsored: async function() {
			return(false);
		}
	});
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const before = await harness.ledgerState([user.account, payer, recipient]);
	const transmitsBefore = harness.transmitSpy.mock.calls.length;

	const response = await sponsorRequest(server, user.account, snapshot);

	expect(response.status).toBe(403);
	expect(response.json).toMatchObject({ ok: false, name: 'KeetaFeeSponsorAnchorRefusedError', reason: 'not-sponsored', published: false });
	const parsed = await Errors.Refused.fromJSON(response.json);
	expect(Errors.Refused.isInstance(parsed)).toBe(true);

	expect(await harness.ledgerState([user.account, payer, recipient])).toEqual(before);
	expect(await harness.env.client.getPendingBlock(user.account)).toBeNull();
	expect(policyCalls).toEqual([{ account: user.account.publicKeyString.get(), blockCount: 1 }]);
	expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBefore);
}, 60_000);

test('T3a-T3c, T3e, T3f: blocks that are not the caller\'s own plain blocks are refused before the policy', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const userA = await harness.newUser();
	const userB = await harness.newUser();
	const recipient = newAccount();
	const { config, policyCalls } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	const before = await harness.ledgerState([userA.account, userB.account, payer, recipient]);
	const transmitsBefore = harness.transmitSpy.mock.calls.length;

	/* T3a: blocks of account B in a request signed by A */
	const blocksOfB = await harness.sendSnapshot(userB.userClient, recipient);
	const blocksOfBResponse = await sponsorRequest(server, userA.account, blocksOfB);
	expectFieldError(blocksOfBResponse, 'blocks[0]');
	expect(blocksOfBResponse.json).toMatchObject({ data: { fields: [{ message: 'The block must be signed by the requesting account alone' }] }});

	/* A block on account B that A signed passes the signer check, and must fail the ownership check */
	const ownership = 'The block must belong to the requesting account';
	const signedByAOnB = await buildBlock(harness, { account: userB.account, signer: userA.account, to: recipient });
	const onBResponse = await sponsorRequest(server, userA.account, encodeBlocks([signedByAOnB]));
	expectFieldError(onBResponse, 'blocks[0]');
	expect(onBResponse.json).toMatchObject({ data: { fields: [{ message: ownership }] }});

	const firstOfA = await buildBlock(harness, { account: userA.account, to: recipient });
	const secondOnB = await buildBlock(harness, { account: userB.account, signer: userA.account, previous: firstOfA.hash.toString(), to: recipient });
	const secondOnBResponse = await sponsorRequest(server, userA.account, encodeBlocks([firstOfA, secondOnB]));
	expectFieldError(secondOnBResponse, 'blocks[1]');
	expect(secondOnBResponse.json).toMatchObject({ data: { fields: [{ message: ownership }] }});

	/* T3b: a fee block */
	const feeBlock = await buildBlock(harness, { account: userA.account, to: payer, purpose: KeetaNet.lib.Block.Purpose.FEE });
	expect(feeBlock.purpose).toBe(KeetaNet.lib.Block.Purpose.FEE);
	const feeResponse = await sponsorRequest(server, userA.account, encodeBlocks([feeBlock]));
	expectFieldError(feeResponse, 'blocks[0]');
	expect(feeResponse.json).toMatchObject({ data: { fields: [{ message: 'A fee block cannot be sponsored' }] }});

	/* T3c: a block of another network */
	const otherNetwork = harness.network === KeetaNet.UserClient.Config.NetworkIDs.test ? KeetaNet.UserClient.Config.NetworkIDs.dev : KeetaNet.UserClient.Config.NetworkIDs.test;
	const foreignBlock = await buildBlock(harness, { account: userA.account, to: recipient, network: otherNetwork });
	const foreignResponse = await sponsorRequest(server, userA.account, encodeBlocks([foreignBlock]));
	expectFieldError(foreignResponse, 'blocks[0]');
	expect(foreignResponse.json).toMatchObject({ data: { fields: [{ message: 'The block is for another network' }] }});

	/* T3e: a block whose signer is not its account */
	const otherSigner = await buildBlock(harness, { account: userA.account, signer: userB.account, to: recipient });
	const otherSignerResponse = await sponsorRequest(server, userA.account, encodeBlocks([otherSigner]));
	expectFieldError(otherSignerResponse, 'blocks[0]');
	expect(otherSignerResponse.json).toMatchObject({ data: { fields: [{ message: 'The block must be signed by the requesting account alone' }] }});

	/* T3e: a block with an altered signature */
	const valid = await harness.sendSnapshot(userA.userClient, recipient);
	const altered = Buffer.from(valid[0] ?? '', 'base64');
	altered[altered.length - 1] = (altered[altered.length - 1] ?? 0) ^ 0x01;
	/* The altered block cannot be parsed, so the request names the hash of the original */
	const alteredURL = sponsorURL(server);
	const alteredResponse = await post(alteredURL, await signedBody(alteredURL, userA.account, [altered.toString('base64')], userA.account, hashesOf(valid)));
	expectFieldError(alteredResponse, 'blocks[0]');
	expect(alteredResponse.json).toMatchObject({ data: { fields: [{ message: 'Not a validly signed block' }] }});

	/* T3f: a valid first block and a second block of another account */
	const secondOfB = await buildBlock(harness, { account: userB.account, previous: hashesOf(valid)[0] ?? '', to: recipient });
	const mixedResponse = await sponsorRequest(server, userA.account, [...valid, ...encodeBlocks([secondOfB])]);
	expectFieldError(mixedResponse, 'blocks[1]');
	expect(mixedResponse.json).toMatchObject({ data: { fields: [{ message: 'The block must be signed by the requesting account alone' }] }});

	expect(await harness.ledgerState([userA.account, userB.account, payer, recipient])).toEqual(before);
	expect(policyCalls).toEqual([]);
	expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBefore);
}, 60_000);

test('T3d: a request signed by another key, and blocks swapped after signing, are refused', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const intruder = newAccount();
	const recipient = newAccount();
	const { config, policyCalls } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();
	const url = sponsorURL(server);

	const before = await harness.ledgerState([user.account, payer, recipient]);
	const transmitsBefore = harness.transmitSpy.mock.calls.length;
	const snapshot = await harness.sendSnapshot(user.userClient, recipient);

	/* Signed by another key, claiming the user's account */
	expectUserError(await post(url, await signedBody(url, intruder, snapshot, user.account)), 'Invalid signature');

	/* Signed for one set of blocks, sent with another */
	const otherSnapshot = await harness.sendSnapshot(user.userClient, recipient, AMOUNT + 1n);
	const signed = await signedBody(url, user.account, snapshot);
	expectUserError(await post(url, { ...signed, blocks: otherSnapshot }), 'Invalid signature');

	expect(await harness.ledgerState([user.account, payer, recipient])).toEqual(before);
	expect(policyCalls).toEqual([]);
	expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBefore);
}, 60_000);

test('T3g: blocks that do not chain, a first block behind the head, and a repeated block are refused', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config, policyCalls } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	const snapshot = await harness.sendSnapshot(user.userClient, recipient);

	/* Two blocks that both claim to be the first block of the account */
	const firstOpening = await buildBlock(harness, { account: user.account, to: recipient });
	const secondOpening = await buildBlock(harness, { account: user.account, to: recipient, amount: AMOUNT + 1n });

	const before = await harness.ledgerState([user.account, payer, recipient]);
	const transmitsBefore = harness.transmitSpy.mock.calls.length;

	expectUserError(await sponsorRequest(server, user.account, encodeBlocks([firstOpening, secondOpening])), 'The blocks do not form a chain: blocks[1] does not follow blocks[0]');

	/* The same block twice */
	const twice = await sponsorRequest(server, user.account, [...snapshot, ...snapshot]);
	expectFieldError(twice, 'blocks[1]');
	expect(twice.json).toMatchObject({ data: { fields: [{ message: 'The same block is listed more than once' }] }});

	expect(await harness.ledgerState([user.account, payer, recipient])).toEqual(before);

	/* The account moves on, so the first block no longer extends the head */
	await user.userClient.send(recipient, 1n, harness.base);
	const moved = await harness.ledgerState([user.account, payer, recipient]);
	const transmitsAfterMove = harness.transmitSpy.mock.calls.length;
	expectUserError(await sponsorRequest(server, user.account, snapshot), 'The first block does not extend the account head');
	expect(await harness.ledgerState([user.account, payer, recipient])).toEqual(moved);

	expect(policyCalls).toEqual([]);
	expect(transmitsAfterMove - transmitsBefore).toBe(1);
	expect(harness.transmitSpy.mock.calls.length).toBe(transmitsAfterMove);
}, 60_000);

test('T3h: a payer of the sponsor cannot be sponsored', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const recipient = newAccount();
	const { config, policyCalls } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	const snapshot = await harness.sendSnapshot(harness.clientFor(payer), recipient);
	const before = await harness.ledgerState([payer, recipient]);
	const transmitsBefore = harness.transmitSpy.mock.calls.length;

	expectUserError(await sponsorRequest(server, payer, snapshot), 'A fee payer account of this sponsor cannot be sponsored');

	expect(await harness.ledgerState([payer, recipient])).toEqual(before);
	expect(policyCalls).toEqual([]);
	expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBefore);
}, 60_000);

test('T3i: a legacy signature, and a request signed for another sponsor, are refused', async function() {
	const harness = await makeEnv();
	const payerA = await harness.newPayer();
	const payerB = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const sponsorA = sponsorConfig(harness, { payers: [payerA] });
	const sponsorB = sponsorConfig(harness, { payers: [payerB] });
	await using serverA = new KeetaNetFeeSponsorAnchorHTTPServer(sponsorA.config);
	await using serverB = new KeetaNetFeeSponsorAnchorHTTPServer(sponsorB.config);
	await serverA.start();
	await serverB.start();

	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const before = await harness.ledgerState([user.account, payerA, payerB, recipient]);
	const transmitsBefore = harness.transmitSpy.mock.calls.length;

	/* Signed over the operation data only, as clients before request binding sign */
	const legacySigned = await SignData(user.account.assertAccount(), getFeeSponsorSponsorSignable({ account: user.account, blockHashes: hashesOf(snapshot) }));
	expectUserError(await post(sponsorURL(serverA), { account: user.account.publicKeyString.get(), blocks: snapshot, signed: legacySigned }), 'Invalid signature');

	/* Signed for sponsor A, sent to sponsor B */
	const forA = await signedBody(sponsorURL(serverA), user.account, snapshot);
	expectUserError(await post(sponsorURL(serverB), forA), 'Invalid signature');

	expect(await harness.ledgerState([user.account, payerA, payerB, recipient])).toEqual(before);
	expect(sponsorA.policyCalls).toEqual([]);
	expect(sponsorB.policyCalls).toEqual([]);
	expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBefore);
}, 60_000);

test('T4: a quoted fee above the budget is refused before any vote; the same blocks are paid by a sponsor whose budget covers it', async function() {
	const harness = await makeEnv();
	harness.env.fees.setAmount(5n);
	const payerLow = await harness.newPayer();
	const payerHigh = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const low = sponsorConfig(harness, { payers: [payerLow], budget: 4n });
	const high = sponsorConfig(harness, { payers: [payerHigh], budget: 5n });
	await using serverLow = new KeetaNetFeeSponsorAnchorHTTPServer(low.config);
	await using serverHigh = new KeetaNetFeeSponsorAnchorHTTPServer(high.config);
	await serverLow.start();
	await serverHigh.start();

	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const before = await harness.ledgerState([user.account, payerLow, payerHigh, recipient]);
	const transmitsBefore = harness.transmitSpy.mock.calls.length;

	const refused = await sponsorRequest(serverLow, user.account, snapshot);
	expect(refused.status).toBe(403);
	expect(refused.json).toMatchObject({ ok: false, name: 'KeetaFeeSponsorAnchorRefusedError', reason: 'fee-over-budget', published: false });
	expect(await harness.ledgerState([user.account, payerLow, payerHigh, recipient])).toEqual(before);
	expect(await harness.env.client.getPendingBlock(user.account)).toBeNull();
	expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBefore);
	expect(low.policyCalls).toHaveLength(1);

	const paid = await sponsorRequest(serverHigh, user.account, snapshot);
	expect(paid.status).toBe(200);
	expect(paid.json).toMatchObject({ ok: true, published: true, feeAccount: payerHigh.publicKeyString.get() });
	expect(await harness.balance(payerHigh)).toBe((before[2]?.balance ?? 0n) - 5n);
	expect(await harness.balance(payerLow)).toBe(before[1]?.balance);
	expect(await harness.balance(user.account)).toBe((before[0]?.balance ?? 0n) - AMOUNT);
	expect(await harness.balance(recipient)).toBe((before[3]?.balance ?? 0n) + AMOUNT);
}, 60_000);

test('T4b: the budget stays a hard cap when the quotes understate the fee', async function() {
	const harness = await makeEnv();
	harness.env.fees.setAmount(5n);
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer], budget: 4n });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const before = await harness.ledgerState([user.account, payer, recipient]);

	/* The quotes ask no fee; the votes then ask 5 */
	const quoteSpy = vi.spyOn(harness.env.client, 'getVoteQuotes').mockResolvedValueOnce([]);
	const transmitsBefore = harness.transmitSpy.mock.calls.length;

	expectInternalError(await sponsorRequest(server, user.account, snapshot));
	expect(quoteSpy).toHaveBeenCalledTimes(1);
	expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBefore + 1);
	expect(await harness.ledgerState([user.account, payer, recipient])).toEqual(before);

	/* The votes were given: the account holds a pending block until it recovers */
	expect(await harness.env.client.getPendingBlock(user.account)).not.toBeNull();
	const recovered = await user.userClient.recover(true);
	expect(recovered).not.toBeNull();
	expect(await harness.balance(user.account)).toBe((before[0]?.balance ?? 0n) - AMOUNT - 5n);
	expect(await harness.balance(recipient)).toBe((before[2]?.balance ?? 0n) + AMOUNT);
	expect(await harness.balance(payer)).toBe(before[1]?.balance);
}, 60_000);

test('T4c: quotedFeesFitBudgets follows the fee block budget rule', function() {
	const network = KeetaNet.UserClient.Config.NetworkIDs.test;
	const base = KeetaNet.lib.Account.generateBaseAddresses(network).baseToken;
	const issuer = newAccount();
	const other = issuer.generateIdentifier(KeetaNet.lib.Account.AccountKeyAlgorithm.TOKEN, undefined, 0);
	const baseOnly = new Map([[base, 5n]]);

	/* No fee */
	expect(quotedFeesFitBudgets([], baseOnly, base)).toBe(true);
	expect(quotedFeesFitBudgets([{}], baseOnly, base)).toBe(true);
	expect(quotedFeesFitBudgets([{ fee: { amount: 0n }}], baseOnly, base)).toBe(true);

	/* A fee equal to the budget, in the implicit and the explicit base token */
	expect(quotedFeesFitBudgets([{ fee: { amount: 5n }}], baseOnly, base)).toBe(true);
	expect(quotedFeesFitBudgets([{ fee: { amount: 5n, token: base }}], baseOnly, base)).toBe(true);

	/* One above */
	expect(quotedFeesFitBudgets([{ fee: { amount: 6n }}], baseOnly, base)).toBe(false);

	/* Only another token listed */
	expect(quotedFeesFitBudgets([{ fee: { amount: 5n }}], new Map([[other, 1000n]]), base)).toBe(false);

	/* Two quotes that together exceed the budget */
	expect(quotedFeesFitBudgets([{ fee: { amount: 3n }}, { fee: { amount: 3n }}], baseOnly, base)).toBe(false);
	expect(quotedFeesFitBudgets([{ fee: { amount: 2n }}, { fee: { amount: 3n }}], baseOnly, base)).toBe(true);

	/* Alternatives where only the second token fits */
	expect(quotedFeesFitBudgets([{ fee: [{ amount: 10n }, { amount: 2n, token: other }] }], new Map([[base, 5n], [other, 5n]]), base)).toBe(true);

	/* The quote with fewer alternatives is served first, so both fit */
	expect(quotedFeesFitBudgets([
		{ fee: [{ amount: 5n }, { amount: 5n, token: other }] },
		{ fee: { amount: 5n }}
	], new Map([[base, 5n], [other, 5n]]), base)).toBe(true);
});

test('T5: broken input gets a 400 (or 413) and reaches neither the policy nor the publish; the server stays up', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config, policyCalls } = sponsorConfig(harness, { payers: [payer], maxBlocks: 3 });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();
	const url = sponsorURL(server);

	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const valid = await signedBody(url, user.account, snapshot);
	const before = await harness.ledgerState([user.account, payer, recipient]);
	const transmitsBefore = harness.transmitSpy.mock.calls.length;

	expectUserError(await post(url, ''), 'The request body is not valid JSON');
	expectUserError(await post(url, '{'), 'The request body is not valid JSON');

	const notObject = await post(url, '[]');
	expect(notObject.status).toBe(400);
	expect(notObject.json).toMatchObject({ ok: false, name: 'KeetaAnchorUserValidationError' });

	expectFieldError(await post(url, '{}'), 'account');
	expectFieldError(await post(url, { ...valid, blocks: [] }), 'blocks');
	expectFieldError(await post(url, { ...valid, blocks: ['!!!'] }), 'blocks[0]');
	expectFieldError(await post(url, { ...valid, blocks: [Buffer.from('not a block at all').toString('base64')] }), 'blocks[0]');
	expectFieldError(await post(url, { ...valid, blocks: ['AAAA', 'AAAA', 'AAAA', 'AAAA'] }), 'blocks');
	expectFieldError(await post(url, { ...valid, account: 'not-an-account' }), 'account');
	expectFieldError(await post(url, { ...valid, signed: { ...valid.signed, timestamp: 'yesterday' }}), 'signed.timestamp');
	expectUserError(await post(url, { ...valid, signed: { ...valid.signed, signature: '!!!' }}), 'Invalid signature');
	expectUserError(await post(url, { ...valid, signed: { ...valid.signed, signature: Buffer.from('short').toString('base64') }}), 'Invalid signature');
	expectUserError(await post(url, { ...valid, signed: { ...valid.signed, nonce: `${crypto.randomUUID()}~v2~garbage` }}), 'Invalid signature');
	expectUserError(await post(url, valid, 'text/plain'), 'Unsupported content type');

	const oversized = await post(url, 'x'.repeat(1024 * 1024 + 16));
	expect(oversized.status).toBe(413);
	expect(oversized.text).toBe('Payload Too Large');

	expect(await harness.ledgerState([user.account, payer, recipient])).toEqual(before);
	expect(policyCalls).toEqual([]);
	expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBefore);

	const accepted = await post(url, valid);
	expect(accepted.status).toBe(200);
	expect(accepted.json).toMatchObject({ ok: true, published: true });
}, 60_000);

test('T6: concurrent requests share the payers, one publish per payer at a time', async function() {
	const harness = await makeEnv();

	async function round(userCount: number, payerCount: number): Promise<void> {
		/* Funding comes from one account, so it is done one at a time */
		const payers: Account[] = [];
		for (let index = 0; index < payerCount; index++) {
			payers.push(await harness.newPayer());
		}
		const users: { account: Account; userClient: UserClient; }[] = [];
		const recipients: Account[] = [];
		for (let index = 0; index < userCount; index++) {
			users.push(await harness.newUser());
			recipients.push(newAccount());
		}

		/* Hold every request in the policy until all of them have arrived */
		const allArrived = deferred();
		let arrived = 0;
		const { config } = sponsorConfig(harness, {
			payers,
			isSponsored: async function() {
				arrived++;
				if (arrived === userCount) {
					allArrived.resolve();
				}
				await allArrived.promise;
				return(true);
			}
		});
		await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
		await server.start();

		const snapshots = await Promise.all(users.map(async function(user, index) {
			const recipient = recipients[index];
			if (recipient === undefined) {
				throw(new Error('internal error: missing recipient'));
			}
			return(await harness.sendSnapshot(user.userClient, recipient));
		}));
		const usersBefore = await harness.ledgerState(users.map(function(user) {
			return(user.account);
		}));
		const payersBefore = await harness.ledgerState(payers);

		/* Every request gets a handler at once; the barrier is opened whatever happens */
		const settled = Promise.allSettled(users.map(async function(user, index) {
			return(await sponsorRequest(server, user.account, snapshots[index] ?? []));
		}));
		try {
			await within(allArrived.promise, 30_000, 'every request to reach the policy');
		} finally {
			allArrived.resolve();
		}

		const responses = (await settled).map(function(outcome) {
			if (outcome.status === 'rejected') {
				throw(outcome.reason);
			}
			return(outcome.value);
		});

		const feeAccounts = new Map<string, number>();
		for (const response of responses) {
			expect(response.status).toBe(200);
			expect(response.json).toMatchObject({ ok: true, published: true });
			const feeAccount = typeof response.json === 'object' && response.json !== null && 'feeAccount' in response.json ? String(response.json.feeAccount) : '';
			feeAccounts.set(feeAccount, (feeAccounts.get(feeAccount) ?? 0) + 1);
		}

		const usersAfter = await harness.ledgerState(users.map(function(user) {
			return(user.account);
		}));
		for (const [index, entry] of usersAfter.entries()) {
			expect(entry.balance).toBe((usersBefore[index]?.balance ?? 0n) - AMOUNT);
			expect(await harness.balance(recipients[index] ?? newAccount())).toBe(AMOUNT);
		}

		const payersAfter = await harness.ledgerState(payers);
		let paidInTotal = 0n;
		for (const [index, entry] of payersAfter.entries()) {
			paidInTotal += (payersBefore[index]?.balance ?? 0n) - entry.balance;
		}
		expect(paidInTotal).toBe(BigInt(userCount) * 1n);

		for (const payer of payers) {
			expect(feeAccounts.get(payer.publicKeyString.get()) ?? 0).toBeGreaterThanOrEqual(1);
		}
	}

	await round(8, 3);
	await round(4, 1);
}, 120_000);

test('T8a: the same signed request twice is accepted once', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();
	const url = sponsorURL(server);

	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const before = await harness.ledgerState([user.account, payer, recipient]);
	const body = await signedBody(url, user.account, snapshot);

	const first = await post(url, body);
	expect(first.status).toBe(200);

	expectUserError(await post(url, body), /nonce was already used/);

	expect(await harness.balance(recipient)).toBe((before[2]?.balance ?? 0n) + AMOUNT);
	expect(await harness.balance(payer)).toBe((before[1]?.balance ?? 0n) - 1n);
	expect(await harness.balance(user.account)).toBe((before[0]?.balance ?? 0n) - AMOUNT);
}, 60_000);

test('T8b: a second request of an account while its first is under way is refused', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const entered = deferred();
	const release = deferred();
	const { config, policyCalls } = sponsorConfig(harness, {
		payers: [payer],
		isSponsored: async function() {
			entered.resolve();
			await release.promise;
			return(true);
		}
	});
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	const firstSnapshot = await harness.sendSnapshot(user.userClient, recipient);
	const secondSnapshot = await harness.sendSnapshot(user.userClient, recipient, AMOUNT + 1n);
	const before = await harness.ledgerState([user.account, payer, recipient]);

	/* The first request gets a handler at once; the barrier is opened whatever happens */
	const firstOutcome = Promise.allSettled([sponsorRequest(server, user.account, firstSnapshot)]);
	try {
		await within(entered.promise, 30_000, 'the first request to reach the policy');

		expectUserError(await sponsorRequest(server, user.account, secondSnapshot), 'A request for this account is in progress');
		expect(policyCalls).toHaveLength(1);
	} finally {
		release.resolve();
	}

	const [first] = await firstOutcome;
	expect(first?.status).toBe('fulfilled');
	expect(first?.status === 'fulfilled' ? first.value.status : undefined).toBe(200);

	expect(await harness.balance(recipient)).toBe((before[2]?.balance ?? 0n) + AMOUNT);
	expect(await harness.balance(user.account)).toBe((before[0]?.balance ?? 0n) - AMOUNT);
}, 60_000);

test('T8c: the same blocks with a fresh signature after success are refused', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config, policyCalls } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	expect((await sponsorRequest(server, user.account, snapshot)).status).toBe(200);

	const after = await harness.ledgerState([user.account, payer, recipient]);
	const transmitsBefore = harness.transmitSpy.mock.calls.length;
	expectUserError(await sponsorRequest(server, user.account, snapshot), 'The first block does not extend the account head');
	expect(await harness.ledgerState([user.account, payer, recipient])).toEqual(after);
	expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBefore);
	expect(policyCalls).toHaveLength(1);
}, 60_000);

test('T9: on a fee-free network the staple is published without a fee block', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	harness.env.fees.disable();
	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const before = await harness.ledgerState([user.account, payer, recipient]);

	const response = await sponsorRequest(server, user.account, snapshot);
	expect(response.status).toBe(200);
	expect(response.json).toMatchObject({ ok: true, published: true, feeAccount: null });

	const after = await harness.ledgerState([user.account, payer, recipient]);
	expect(after[0]?.balance).toBe((before[0]?.balance ?? 0n) - AMOUNT);
	expect(after[1]).toEqual(before[1]);
	expect(after[2]?.balance).toBe((before[2]?.balance ?? 0n) + AMOUNT);
}, 60_000);

test('T10: the constructor refuses an unusable configuration', async function() {
	const harness = await makeEnv();
	const payer = newAccount();

	function build(change: (config: KeetaAnchorFeeSponsorServerConfig) => void): () => KeetaNetFeeSponsorAnchorHTTPServer {
		const { config } = sponsorConfig(harness, { payers: [payer] });
		change(config);
		return(function() {
			return(new KeetaNetFeeSponsorAnchorHTTPServer(config));
		});
	}

	/* The base configuration itself is accepted */
	expect(build(function() { /* unchanged */ })()).toBeInstanceOf(KeetaNetFeeSponsorAnchorHTTPServer);

	expect(build(function(config) {
		config.feeSponsor.payers = [];
	})).toThrow('at least one account');

	expect(build(function(config) {
		config.feeSponsor.payers = [KeetaNet.lib.Account.fromPublicKeyString(payer.publicKeyString.get())];
	})).toThrow('has no private key');

	const seed = KeetaNet.lib.Account.generateRandomSeed();
	expect(build(function(config) {
		config.feeSponsor.payers = [KeetaNet.lib.Account.fromSeed(seed, 0), KeetaNet.lib.Account.fromSeed(seed, 0)];
	})).toThrow('is listed more than once');

	expect(build(function(config) {
		config.feeSponsor.feeTokenBudgets = new Map();
	})).toThrow('must list at least one token');

	expect(build(function(config) {
		config.feeSponsor.feeTokenBudgets = new Map([[harness.base, 0n]]);
	})).toThrow('must be above zero');

	/* The same token as a second object */
	const sameToken = KeetaNet.lib.Account.generateBaseAddresses(harness.network).baseToken;
	expect(sameToken).not.toBe(harness.base);
	expect(build(function(config) {
		config.feeSponsor.feeTokenBudgets = new Map([[harness.base, 5n], [sameToken, 5n]]);
	})).toThrow('is listed more than once');

	expect(build(function(config) {
		config.feeSponsor.maxBlocks = 0;
	})).toThrow('maxBlocks');

	for (const maxQueueLength of [-1, 1.5]) {
		expect(build(function(config) {
			config.feeSponsor.maxQueueLength = maxQueueLength;
		})).toThrow('maxQueueLength');
	}
	expect(build(function(config) {
		config.feeSponsor.maxQueueLength = 0;
	})()).toBeInstanceOf(KeetaNetFeeSponsorAnchorHTTPServer);

	for (const maxPreVoteMs of [0, Number.NaN, Number.POSITIVE_INFINITY, 300_001]) {
		expect(build(function(config) {
			config.feeSponsor.maxPreVoteMs = maxPreVoteMs;
		})).toThrow('maxPreVoteMs');
	}
	expect(build(function(config) {
		config.feeSponsor.maxPreVoteMs = 300_000;
	})()).toBeInstanceOf(KeetaNetFeeSponsorAnchorHTTPServer);
}, 60_000);

test('T11: the metadata names the sponsor operation with required account authentication, signed when a signer is set', async function() {
	const harness = await makeEnv();
	const payer = newAccount();
	const signer = newAccount();

	await using plainServer = new KeetaNetFeeSponsorAnchorHTTPServer(sponsorConfig(harness, { payers: [payer] }).config);
	await using signedServer = new KeetaNetFeeSponsorAnchorHTTPServer(sponsorConfig(harness, { payers: [payer], metadataSigner: signer }).config);
	await plainServer.start();
	await signedServer.start();

	const plain = await plainServer.serviceMetadata();
	expect(plain.operations.sponsor).toEqual({
		url: sponsorURL(plainServer).toString(),
		options: { authentication: { method: 'keeta-account', type: 'required' }}
	});
	expect(plain.account).toBeUndefined();
	expect(plain.signed).toBeUndefined();

	const signed = await signedServer.serviceMetadata();
	expect(signed.operations.sponsor).toEqual({
		url: sponsorURL(signedServer).toString(),
		options: { authentication: { method: 'keeta-account', type: 'required' }}
	});
	expect(signed.account).toBe(signer.publicKeyString.get());
	expect(typeof signed.signed?.nonce).toBe('string');
	expect(typeof signed.signed?.timestamp).toBe('string');
	expect(typeof signed.signed?.signature).toBe('string');
}, 60_000);

test('T18: a publish that fails after the votes is a 500; the user recovers with recover(true), and the payer keeps paying', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const otherUser = await harness.newUser();
	const recipient = newAccount();
	const elsewhere = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const before = await harness.ledgerState([user.account, recipient]);

	/*
	 * The payer's head moves inside the fee callback, after its fee block
	 * was made (as probe Q10 did): the permanent votes are refused, after
	 * the user's temporary votes were given
	 */
	const realTransmit = harness.env.client.transmit.bind(harness.env.client);
	const payerClient = harness.clientFor(payer);
	let feeBlockMade = false;
	harness.transmitSpy.mockImplementationOnce(async function(blocks, options) {
		const generateFeeBlock = options?.generateFeeBlock;
		if (generateFeeBlock === undefined) {
			throw(new Error('internal error: no fee callback'));
		}

		return(await realTransmit(blocks, {
			...options,
			generateFeeBlock: async function(staple, feeOptions) {
				const feeBlock = await generateFeeBlock(staple, feeOptions);
				feeBlockMade = true;
				await payerClient.send(elsewhere, 1n, harness.base);
				return(feeBlock);
			}
		}));
	});

	expectInternalError(await sponsorRequest(server, user.account, snapshot));
	expect(feeBlockMade).toBe(true);
	expect(await harness.ledgerState([user.account, recipient])).toEqual(before);

	expect(await harness.env.client.getPendingBlock(user.account)).not.toBeNull();
	expect(await user.userClient.recover(true)).not.toBeNull();
	expect(await harness.balance(user.account)).toBe((before[0]?.balance ?? 0n) - AMOUNT - 1n);
	expect(await harness.balance(recipient)).toBe((before[1]?.balance ?? 0n) + AMOUNT);

	/* The payer holds no pending block, so it was not taken out of the pool */
	expect(await harness.env.client.getPendingBlock(payer)).toBeNull();
	const otherSnapshot = await harness.sendSnapshot(otherUser.userClient, recipient);
	const next = await sponsorRequest(server, otherUser.account, otherSnapshot);
	expect(next.status).toBe(200);
	expect(next.json).toMatchObject({ ok: true, published: true, feeAccount: payer.publicKeyString.get() });
}, 60_000);

test('T25: a payer without funds is refused before any vote, and pays once it is funded', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer(0n);
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config, policyCalls } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const before = await harness.ledgerState([user.account, payer, recipient]);
	const transmitsBefore = harness.transmitSpy.mock.calls.length;

	expectUnavailable(await sponsorRequest(server, user.account, snapshot), 'no-payer');
	expect(policyCalls).toHaveLength(1);
	expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBefore);
	expect(await harness.ledgerState([user.account, payer, recipient])).toEqual(before);
	expect(await harness.env.client.getPendingBlock(user.account)).toBeNull();

	/* Funded, the same payer pays for the same blocks */
	await harness.env.give(payer, 1000n);
	const paid = await sponsorRequest(server, user.account, snapshot);
	expect(paid.status).toBe(200);
	expect(paid.json).toMatchObject({ ok: true, published: true, feeAccount: payer.publicKeyString.get() });
	expect(await harness.balance(payer)).toBe(1000n - 1n);
	expect(await harness.balance(user.account)).toBe((before[0]?.balance ?? 0n) - AMOUNT);
	expect(await harness.balance(recipient)).toBe((before[2]?.balance ?? 0n) + AMOUNT);
}, 60_000);

test('T19: a policy that fails or answers anything but a boolean is a 503 internal-error that does not leak; a policy that changes its input does not change the publish', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const distinctive = 'distinctive policy message 7f3a';

	let mode: 'plain' | 'user-error' | 'refused' | 'not-boolean' | 'mutate' = 'plain';
	const { config, policyCalls } = sponsorConfig(harness, {
		payers: [payer],
		isSponsored: async function(input) {
			switch (mode) {
				case 'plain':
					throw(new Error(distinctive));
				case 'user-error':
					throw(new KeetaAnchorUserError(distinctive));
				case 'refused':
					throw(new Errors.Refused({ reason: 'not-sponsored' }, distinctive));
				case 'not-boolean':
					// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
					return('yes' as unknown as boolean);
				case 'mutate':
					input.blocks.splice(0);
					return(true);
			}
		}
	});
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const before = await harness.ledgerState([user.account, payer, recipient]);
	const transmitsBefore = harness.transmitSpy.mock.calls.length;

	for (const failingMode of ['plain', 'user-error', 'refused', 'not-boolean'] as const) {
		mode = failingMode;
		const response = await sponsorRequest(server, user.account, snapshot);
		expectUnavailable(response, 'internal-error');
		expect(response.text).not.toContain(distinctive);
	}

	expect(policyCalls).toHaveLength(4);
	expect(await harness.ledgerState([user.account, payer, recipient])).toEqual(before);
	expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBefore);

	mode = 'mutate';
	const response = await sponsorRequest(server, user.account, snapshot);
	expect(response.status).toBe(200);
	expect(await harness.balance(user.account)).toBe((before[0]?.balance ?? 0n) - AMOUNT);
	expect(await harness.balance(recipient)).toBe((before[2]?.balance ?? 0n) + AMOUNT);
}, 60_000);

test('T20: changing the budget map after construction does not change the cap', async function() {
	const harness = await makeEnv();
	harness.env.fees.setAmount(5n);
	const payerA = await harness.newPayer();
	const payerB = await harness.newPayer();
	const userA = await harness.newUser();
	const userB = await harness.newUser();
	const recipient = newAccount();

	/* Budget 5 is enough; lowering the caller's map afterwards must not matter */
	const enoughBudget = new Map([[harness.base, 5n]]);
	await using enough = new KeetaNetFeeSponsorAnchorHTTPServer(sponsorConfig(harness, { payers: [payerA], feeTokenBudgets: enoughBudget }).config);
	await enough.start();
	enoughBudget.set(harness.base, 1n);

	/* Budget 4 is not; raising the caller's map afterwards must not matter */
	const lowBudget = new Map([[harness.base, 4n]]);
	await using low = new KeetaNetFeeSponsorAnchorHTTPServer(sponsorConfig(harness, { payers: [payerB], feeTokenBudgets: lowBudget }).config);
	await low.start();
	lowBudget.set(harness.base, 1000n);

	const paid = await sponsorRequest(enough, userA.account, await harness.sendSnapshot(userA.userClient, recipient));
	expect(paid.status).toBe(200);

	const refused = await sponsorRequest(low, userB.account, await harness.sendSnapshot(userB.userClient, recipient));
	expect(refused.status).toBe(403);
	expect(refused.json).toMatchObject({ reason: 'fee-over-budget' });
	expect(await harness.env.client.getPendingBlock(userB.account)).toBeNull();
}, 60_000);

test('T21: a publish that reports it did not happen, or reports a publish flag that is not a literal true, is an internal error', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	/* A usable staple from a real publish of someone else, so only the flag is wrong */
	const bystander = await harness.newUser();
	const bystanderBlocks = await harness.sendSnapshot(bystander.userClient, recipient, 1n);
	const realResult = await bystander.userClient.transmit(bystanderBlocks.map(function(entry) {
		return(new KeetaNet.lib.Block(entry));
	}));
	expect(realResult.publish).toBe(true);
	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const before = await harness.ledgerState([user.account, payer, recipient]);

	const notPublished: Awaited<ReturnType<typeof harness.env.client.transmit>> = { ...realResult, publish: false };
	// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
	const truthyFlag: Awaited<ReturnType<typeof harness.env.client.transmit>> = { ...realResult, publish: 1 as unknown as boolean };

	for (const fakeResult of [notPublished, truthyFlag]) {
		const transmitsBefore = harness.transmitSpy.mock.calls.length;
		harness.transmitSpy.mockImplementationOnce(async function() {
			return(fakeResult);
		});

		expectInternalError(await sponsorRequest(server, user.account, snapshot));
		expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBefore + 1);
		expect(await harness.ledgerState([user.account, payer, recipient])).toEqual(before);
	}
}, 60_000);

test('T21b: a publish reported as not done after a fee block was made runs the pending check for that payer', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	const snapshot = await harness.sendSnapshot(user.userClient, recipient);

	const realTransmit = harness.env.client.transmit.bind(harness.env.client);
	harness.transmitSpy.mockImplementationOnce(async function(blocks, options) {
		const result = await realTransmit(blocks, options);
		return({ ...result, publish: false });
	});
	const pendingSpy = vi.spyOn(harness.env.client, 'getPendingBlock');

	expectInternalError(await sponsorRequest(server, user.account, snapshot));

	const payerChecks = pendingSpy.mock.calls.filter(function([account]) {
		return(KeetaNet.lib.Account.toAccount(account).comparePublicKey(payer));
	});
	expect(payerChecks).toHaveLength(1);
}, 60_000);

test('T23: a payer that may hold a pending block after a failed publish is retired', async function() {
	const harness = await makeEnv();
	const recipient = newAccount();

	/*
	 * Make the next sponsored publish fail only after the payer's fee
	 * block was made: the real fee callback runs to completion, then the
	 * transmit is made to reject
	 */
	function failAfterFeeBlock(): { feeAccount: () => string | undefined; } {
		const realTransmit = harness.env.client.transmit.bind(harness.env.client);
		let feeAccount: string | undefined;
		harness.transmitSpy.mockImplementationOnce(async function(blocks, options) {
			const generateFeeBlock = options?.generateFeeBlock;
			if (generateFeeBlock === undefined) {
				throw(new Error('internal error: no fee callback'));
			}

			return(await realTransmit(blocks, {
				...options,
				generateFeeBlock: async function(staple, feeOptions) {
					const feeBlock = await generateFeeBlock(staple, feeOptions);
					feeAccount = feeBlock.account.publicKeyString.get();
					throw(new Error('injected failure after the fee block was made'));
				}
			}));
		});

		return({
			feeAccount: function() {
				return(feeAccount);
			}
		});
	}

	/* A funded user with signed blocks, made before any mock is installed */
	async function prepare(): Promise<{ account: Account; snapshot: string[]; }> {
		const user = await harness.newUser();
		return({ account: user.account, snapshot: await harness.sendSnapshot(user.userClient, recipient) });
	}

	async function request(server: KeetaNetFeeSponsorAnchorHTTPServer, prepared?: { account: Account; snapshot: string[]; }): Promise<{ status: number; json: unknown; }> {
		const user = prepared ?? await prepare();
		return(await sponsorRequest(server, user.account, user.snapshot));
	}

	/* Any block will do as the pending block the payer is reported to hold */
	const someBlock = new KeetaNet.lib.Block((await prepare()).snapshot[0] ?? '');

	/* A logger that fails for every line of the fee sponsor server, and for no other */
	const loggerCalls: string[] = [];
	function throwingLogger(): Logger {
		function line(level: string) {
			return(function(...args: unknown[]): void {
				if (args[0] === 'KeetaFeeSponsorAnchorHTTPServer') {
					loggerCalls.push(level);
					throw(new Error(`logger failed on ${level}`));
				}
			});
		}

		return({ log: line('log'), debug: line('debug'), info: line('info'), warn: line('warn'), error: line('error') });
	}

	const retirementLines: { [report: string]: string[]; } = {};
	for (const pendingReport of ['pending', 'unreadable', 'logger-throws'] as const) {
		const payers = [await harness.newPayer(), await harness.newPayer()];
		const { config } = sponsorConfig(harness, { payers });
		const recorded = recordingLogger();
		if (pendingReport === 'logger-throws') {
			config.logger = throwingLogger();
		} else {
			config.logger = recorded.logger;
		}
		await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
		await server.start();

		const failing = await prepare();
		const injected = failAfterFeeBlock();
		const pendingSpy = vi.spyOn(harness.env.client, 'getPendingBlock');
		const realHead = harness.env.client.getHeadBlock.bind(harness.env.client);
		const headSpy = vi.spyOn(harness.env.client, 'getHeadBlock');
		if (pendingReport === 'unreadable') {
			/*
			 * What the library does when no representative answers (see
			 * the library test below): the pending read gives null, the
			 * head read rejects. Only the payers' heads are made unreadable.
			 */
			pendingSpy.mockResolvedValueOnce(null);
			headSpy.mockImplementation(async function(account, rep) {
				const isPayer = payers.some(function(payer) {
					return(KeetaNet.lib.Account.toAccount(account).comparePublicKey(payer));
				});
				if (isPayer) {
					throw(new Error('no representative answered'));
				}
				return(await realHead(account, rep));
			});
		} else {
			pendingSpy.mockResolvedValueOnce(someBlock);
		}

		expectInternalError(await request(server, failing));
		expect(pendingSpy).toHaveBeenCalledTimes(1);
		const checkedAccount = pendingSpy.mock.calls[0]?.[0];
		pendingSpy.mockRestore();
		if (pendingReport === 'unreadable') {
			const payerHeadReads = headSpy.mock.calls.filter(function([account]) {
				return(KeetaNet.lib.Account.toAccount(account).publicKeyString.get() === injected.feeAccount());
			});
			expect(payerHeadReads).toHaveLength(1);
		}
		headSpy.mockRestore();

		const retired = injected.feeAccount();
		expect(retired).toBeDefined();
		/* The pending check asked about the account of the fee block that was made */
		expect(checkedAccount === undefined ? undefined : KeetaNet.lib.Account.toAccount(checkedAccount).publicKeyString.get()).toBe(retired);
		const other = payers.find(function(payer) {
			return(payer.publicKeyString.get() !== retired);
		});
		if (other === undefined) {
			throw(new Error('internal error: no surviving payer'));
		}

		/* The retired payer is visible as such */
		expect(server.payerStatus()).toEqual(payers.map(function(payer) {
			const account = payer.publicKeyString.get();
			return({ account, retired: account === retired });
		}));
		retirementLines[pendingReport] = recorded.lines('error').filter(function(line) {
			return(line.includes('taken out of the pool'));
		});
		/* One of two payers is left: no line about every payer */
		expect(recorded.lines().filter(function(line) {
			return(line.includes('Every payer is taken out of the pool'));
		})).toEqual([]);

		const otherBefore = await harness.balance(other);
		for (let round = 0; round < 2; round++) {
			const response = await request(server);
			expect(response.status).toBe(200);
			expect(response.json).toMatchObject({ feeAccount: other.publicKeyString.get() });
		}
		expect(await harness.balance(other)).toBe(otherBefore - 2n);

		if (pendingReport === 'logger-throws') {
			/* The logger did fail: on the failed publish, and on each successful one */
			expect(loggerCalls.filter(function(level) {
				return(level === 'error');
			}).length).toBeGreaterThanOrEqual(1);
			expect(loggerCalls.filter(function(level) {
				return(level === 'info');
			})).toHaveLength(2);
		}
	}

	/* A payer that reports a pending block and one whose state cannot be read are logged differently */
	expect(retirementLines['pending']).toHaveLength(1);
	expect(retirementLines['pending']?.[0]).toContain('holds a pending block and is taken out of the pool');
	expect(retirementLines['unreadable']).toHaveLength(1);
	expect(retirementLines['unreadable']?.[0]).toContain('cannot be read, so it is taken out of the pool');

	/* With a single payer, retiring it leaves nothing to pay with */
	const single = await harness.newPayer();
	const singleConfig = sponsorConfig(harness, { payers: [single] }).config;
	const singleRecorded = recordingLogger();
	singleConfig.logger = singleRecorded.logger;
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(singleConfig);
	await server.start();
	const failing = await prepare();
	const injected = failAfterFeeBlock();
	const pendingSpy = vi.spyOn(harness.env.client, 'getPendingBlock');
	pendingSpy.mockResolvedValueOnce(someBlock);
	expectInternalError(await request(server, failing));
	expect(pendingSpy).toHaveBeenCalledTimes(1);
	pendingSpy.mockRestore();
	expect(injected.feeAccount()).toBe(single.publicKeyString.get());
	expect(server.payerStatus()).toEqual([{ account: single.publicKeyString.get(), retired: true }]);

	/* The line for the last payer names the request and the payer */
	const everyPayerLines = singleRecorded.lines('error').filter(function(line) {
		return(line.includes('Every payer is taken out of the pool'));
	});
	expect(everyPayerLines).toHaveLength(1);
	expect(everyPayerLines[0]).toContain('no-payer');
	expect(everyPayerLines[0]).toContain(`account ${failing.account.publicKeyString.get()}`);
	expect(everyPayerLines[0]).toContain(`payer ${single.publicKeyString.get()}`);

	expectUnavailable(await request(server), 'no-payer');
}, 120_000);

test('T24: blocks the ledger refuses at the quote step are the caller\'s mistake: a 400 that names the code only', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config, policyCalls } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	/* A send above the balance */
	const overspend = await harness.sendSnapshot(user.userClient, recipient, 1_000_000n);
	const before = await harness.ledgerState([user.account, payer, recipient]);
	const transmitsBefore = harness.transmitSpy.mock.calls.length;

	const response = await sponsorRequest(server, user.account, overspend);
	expect(response.status).toBe(400);
	expect(response.json).toMatchObject({ ok: false, name: 'KeetaAnchorUserError', error: 'The network refused the blocks: LEDGER_INVALID_BALANCE' });
	expect(response.text).not.toContain('Resulting balance');

	expect(policyCalls).toHaveLength(1);
	expect(await harness.ledgerState([user.account, payer, recipient])).toEqual(before);
	expect(await harness.env.client.getPendingBlock(user.account)).toBeNull();
	expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBefore);
}, 60_000);

test('library: with no representative reachable, getPendingBlock resolves null while getHeadBlock rejects', async function() {
	/* A port that was just closed */
	const closing = http.createServer();
	await new Promise<void>(function(resolve) {
		closing.listen(0, resolve);
	});
	const address = closing.address();
	if (address === null || typeof address !== 'object') {
		throw(new Error('internal error: no port'));
	}
	await new Promise<void>(function(resolve) {
		closing.close(function() {
			resolve();
		});
	});

	const client = new KeetaNet.Client([{
		key: newAccount(),
		endpoints: {
			api: `http://localhost:${address.port}/api`,
			p2p: `ws://localhost:${address.port}/p2p`
		}
	}]);

	try {
		const account = newAccount();
		expect(await client.getPendingBlock(account)).toBeNull();
		await expect(client.getHeadBlock(account)).rejects.toThrow();
	} finally {
		await client.destroy();
	}
}, 60_000);

/* The network asks the fee as 2 in the base token or 3 in another token; the budgets are 5 of each */
async function twoTokenSetup(harness: SponsorEnv): Promise<{ other: TokenAddress; budgets: Map<TokenAddress, bigint>; }> {
	const other = await newToken(harness);
	harness.env.fees.setAlternatives([{ amount: 2n }, { amount: 3n, token: other }]);
	return({ other, budgets: new Map([[harness.base, 5n], [other, 5n]]) });
}

function keyOf(account: Account | TokenAddress): string {
	return(account.publicKeyString.get());
}

test('T28a: a payer without base token pays in the other token', async function() {
	const harness = await makeEnv();
	const { other, budgets } = await twoTokenSetup(harness);
	const payer = await harness.newPayer(0n);
	await giveToken(harness, other, payer, 100n);
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer], feeTokenBudgets: budgets });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	const users: { account: Account; snapshot: string[]; }[] = [];
	for (let index = 0; index < 3; index++) {
		const user = await harness.newUser();
		users.push({ account: user.account, snapshot: await harness.sendSnapshot(user.userClient, recipient) });
	}

	const builder = spyOnFeeBlockBuilder(harness);
	try {
		let otherBalance = await harness.env.client.getBalance(payer, other);
		for (const user of users) {
			const response = await sponsorRequest(server, user.account, user.snapshot);
			expect(response.status).toBe(200);
			expect(response.json).toMatchObject({ ok: true, published: true, feeAccount: keyOf(payer) });
			expect(await harness.env.client.getPendingBlock(user.account)).toBeNull();

			const balanceAfter = await harness.env.client.getBalance(payer, other);
			expect(balanceAfter).toBe(otherBalance - 3n);
			otherBalance = balanceAfter;
		}

		expect(await harness.balance(payer)).toBe(0n);
		expect(builder.budgets()).toEqual([
			[[keyOf(other), 5n]],
			[[keyOf(other), 5n]],
			[[keyOf(other), 5n]]
		]);
	} finally {
		builder.restore();
	}
}, 60_000);

test('T28b: a payer with too little base token pays in the other token', async function() {
	const harness = await makeEnv();
	const { other, budgets } = await twoTokenSetup(harness);
	const payer = await harness.newPayer(1n);
	await giveToken(harness, other, payer, 100n);
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer], feeTokenBudgets: budgets });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();
	const snapshot = await harness.sendSnapshot(user.userClient, recipient);

	const builder = spyOnFeeBlockBuilder(harness);
	try {
		const response = await sponsorRequest(server, user.account, snapshot);
		expect(response.status).toBe(200);
		expect(response.json).toMatchObject({ feeAccount: keyOf(payer) });
		expect(await harness.env.client.getBalance(payer, other)).toBe(97n);
		expect(await harness.balance(payer)).toBe(1n);
		expect(builder.budgets()).toEqual([[[keyOf(harness.base), 1n], [keyOf(other), 5n]]]);
	} finally {
		builder.restore();
	}
}, 60_000);

test('T28c: a payer with enough of both tokens pays in the base token', async function() {
	const harness = await makeEnv();
	const { other, budgets } = await twoTokenSetup(harness);
	const payer = await harness.newPayer(1000n);
	await giveToken(harness, other, payer, 100n);
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer], feeTokenBudgets: budgets });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();
	const snapshot = await harness.sendSnapshot(user.userClient, recipient);

	const builder = spyOnFeeBlockBuilder(harness);
	try {
		const response = await sponsorRequest(server, user.account, snapshot);
		expect(response.status).toBe(200);
		expect(response.json).toMatchObject({ feeAccount: keyOf(payer) });
		expect(await harness.balance(payer)).toBe(998n);
		expect(await harness.env.client.getBalance(payer, other)).toBe(100n);
		expect(builder.budgets()).toEqual([[[keyOf(harness.base), 5n], [keyOf(other), 5n]]]);
	} finally {
		builder.restore();
	}
}, 60_000);

test('T28d: the cap of the fee block follows the payer\'s balance', async function() {
	const harness = await makeEnv({ fee: 3n });
	const payer = await harness.newPayer(4n);
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer], budget: 5n });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();
	const snapshot = await harness.sendSnapshot(user.userClient, recipient);

	const builder = spyOnFeeBlockBuilder(harness);
	try {
		const response = await sponsorRequest(server, user.account, snapshot);
		expect(response.status).toBe(200);
		expect(response.json).toMatchObject({ feeAccount: keyOf(payer) });
		expect(await harness.balance(payer)).toBe(1n);
		expect(builder.budgets()).toEqual([[[keyOf(harness.base), 4n]]]);
	} finally {
		builder.restore();
	}
}, 60_000);

test('T28e: on a fee-free network a payer without funds still publishes, and no fee block is built', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer(0n);
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();
	harness.env.fees.disable();
	const snapshot = await harness.sendSnapshot(user.userClient, recipient);

	const builder = spyOnFeeBlockBuilder(harness);
	try {
		const response = await sponsorRequest(server, user.account, snapshot);
		expect(response.status).toBe(200);
		expect(response.json).toMatchObject({ ok: true, published: true, feeAccount: null });
		expect(builder.budgets()).toEqual([]);
	} finally {
		builder.restore();
	}
}, 60_000);

test('T28f: an empty map of budgets never reaches the fee block builder', async function() {
	const harness = await makeEnv();
	const { other } = await twoTokenSetup(harness);
	const payer = await harness.newPayer(1000n);
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer], feeTokenBudgets: new Map([[other, 5n]]) });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();
	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const payerBefore = await harness.balance(payer);

	/* The quotes ask no fee; the votes then ask one, which the payer cannot pay within the budgets */
	const quoteSpy = vi.spyOn(harness.env.client, 'getVoteQuotes').mockResolvedValueOnce([]);
	const builder = spyOnFeeBlockBuilder(harness);
	try {
		expectInternalError(await sponsorRequest(server, user.account, snapshot));
		expect(builder.budgets()).toEqual([]);
	} finally {
		builder.restore();
		quoteSpy.mockRestore();
	}

	expect(await harness.balance(payer)).toBe(payerBefore);
	expect(await harness.env.client.getPendingBlock(user.account)).not.toBeNull();
}, 60_000);

test('T29a: a payer without funds among three is skipped; the policy and the quotes are asked once per request', async function() {
	const harness = await makeEnv();
	const fundedA = await harness.newPayer();
	const unfunded = await harness.newPayer(0n);
	const fundedB = await harness.newPayer();
	const { config, policyCalls } = sponsorConfig(harness, { payers: [fundedA, unfunded, fundedB] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	const users: { account: Account; snapshot: string[]; }[] = [];
	for (let index = 0; index < 18; index++) {
		const user = await harness.newUser();
		users.push({ account: user.account, snapshot: await harness.sendSnapshot(user.userClient, newAccount()) });
	}

	const fundedKeys = [keyOf(fundedA), keyOf(fundedB)];
	const quoteSpy = vi.spyOn(harness.env.client, 'getVoteQuotes');
	try {
		/* Six in a row */
		for (const user of users.slice(0, 6)) {
			const response = await sponsorRequest(server, user.account, user.snapshot);
			expect(response.status).toBe(200);
			const feeAccount = typeof response.json === 'object' && response.json !== null && 'feeAccount' in response.json ? response.json.feeAccount : undefined;
			expect(fundedKeys).toContain(feeAccount);
		}

		/* Twelve at once */
		const responses = await Promise.all(users.slice(6).map(async function(user) {
			return(await sponsorRequest(server, user.account, user.snapshot));
		}));
		for (const response of responses) {
			expect(response.status).toBe(200);
			const feeAccount = typeof response.json === 'object' && response.json !== null && 'feeAccount' in response.json ? response.json.feeAccount : undefined;
			expect(fundedKeys).toContain(feeAccount);
		}

		expect(policyCalls).toHaveLength(18);
		expect(quoteSpy).toHaveBeenCalledTimes(18);
	} finally {
		quoteSpy.mockRestore();
	}

	expect(await harness.balance(unfunded)).toBe(0n);
	expect(await harness.env.client.getHeadBlock(unfunded)).toBeNull();
}, 120_000);

test('T29b: when no payer can pay, the answer is a 503 that says nothing was published', async function() {
	const harness = await makeEnv();
	const payerA = await harness.newPayer(0n);
	const payerB = await harness.newPayer(0n);
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config, policyCalls } = sponsorConfig(harness, { payers: [payerA, payerB] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const before = await harness.ledgerState([user.account, payerA, payerB, recipient]);
	const transmitsBefore = harness.transmitSpy.mock.calls.length;
	const quoteSpy = vi.spyOn(harness.env.client, 'getVoteQuotes');

	const response = await sponsorRequest(server, user.account, snapshot);
	expect(response.status).toBe(503);
	expect(response.json).toEqual({
		ok: false,
		retryable: true,
		error: 'The sponsor has no payer that can pay the fee for this request right now',
		name: 'KeetaFeeSponsorAnchorUnavailableError',
		reason: 'no-payer',
		published: false
	});
	expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBefore);
	expect(quoteSpy).toHaveBeenCalledTimes(1);
	quoteSpy.mockRestore();
	expect(policyCalls).toHaveLength(1);
	expect(await harness.env.client.getPendingBlock(user.account)).toBeNull();
	expect(await harness.ledgerState([user.account, payerA, payerB, recipient])).toEqual(before);

	/* Funded, a payer publishes the same blocks */
	await harness.env.give(payerB, 1000n);
	const paid = await sponsorRequest(server, user.account, snapshot);
	expect(paid.status).toBe(200);
	expect(paid.json).toMatchObject({ ok: true, published: true, feeAccount: keyOf(payerB) });
}, 60_000);

test('T29c: a failed read before the votes is a 503 internal-error that does not leak; the next request is served', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();
	const distinctive = 'distinctive read failure 41c9';

	for (const failing of ['getVoteQuotes', 'getBalance', 'getHeadBlock'] as const) {
		const user = await harness.newUser();
		const snapshot = await harness.sendSnapshot(user.userClient, recipient);
		const transmitsBefore = harness.transmitSpy.mock.calls.length;

		const spy = vi.spyOn(harness.env.client, failing).mockRejectedValueOnce(new Error(distinctive));
		let response: { status: number; json: unknown; text: string; };
		try {
			response = await sponsorRequest(server, user.account, snapshot);
		} finally {
			spy.mockRestore();
		}

		expect({ failing, status: response.status }).toEqual({ failing, status: 503 });
		expectUnavailable(response, 'internal-error');
		expect(response.text).not.toContain(distinctive);
		expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBefore);
		expect(await harness.env.client.getPendingBlock(user.account)).toBeNull();

		const next = await sponsorRequest(server, user.account, snapshot);
		expect(next.status).toBe(200);
		expect(next.json).toMatchObject({ feeAccount: keyOf(payer) });
	}
}, 60_000);

test('T29d: once the publish was started no other payer is tried', async function() {
	const harness = await makeEnv();
	const payerA = await harness.newPayer();
	const payerB = await harness.newPayer();
	const user = await harness.newUser();
	const otherUser = await harness.newUser();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payerA, payerB] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const otherSnapshot = await harness.sendSnapshot(otherUser.userClient, recipient);
	const balancesBefore = [await harness.balance(payerA), await harness.balance(payerB)];

	/*
	 * The publish fails after the fee block was made. The forwarded call
	 * goes to the unwatched method, so the spy counts only the server's
	 * own calls.
	 */
	const realTransmit = KeetaNet.Client.prototype.transmit.bind(harness.env.client);
	let feeAccount: string | undefined;
	harness.transmitSpy.mockImplementationOnce(async function(blocks, options) {
		const generateFeeBlock = options?.generateFeeBlock;
		if (generateFeeBlock === undefined) {
			throw(new Error('internal error: no fee callback'));
		}

		return(await realTransmit(blocks, {
			...options,
			generateFeeBlock: async function(staple, feeOptions) {
				const feeBlock = await generateFeeBlock(staple, feeOptions);
				feeAccount = feeBlock.account.publicKeyString.get();
				throw(new Error('injected failure after the fee block was made'));
			}
		}));
	});

	const transmitsBefore = harness.transmitSpy.mock.calls.length;
	expectInternalError(await sponsorRequest(server, user.account, snapshot));
	expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBefore + 1);
	expect(feeAccount).toBe(keyOf(payerA));
	expect([await harness.balance(payerA), await harness.balance(payerB)]).toEqual(balancesBefore);

	const next = await sponsorRequest(server, otherUser.account, otherSnapshot);
	expect(next.status).toBe(200);
}, 60_000);

test('T29e: a restored Errors.Unavailable is always a retryable 503', async function() {
	const body: unknown = JSON.parse(new Errors.Unavailable({ reason: 'busy' }).asErrorResponse('application/json').error);
	if (typeof body !== 'object' || body === null) {
		throw(new Error('internal error: the body is not an object'));
	}

	const restored = await Errors.Unavailable.fromJSON({ ...body, statusCode: 200, retryable: false });
	expect(Errors.Unavailable.isInstance(restored)).toBe(true);
	expect(restored.statusCode).toBe(503);
	expect(restored.retryable).toBe(true);
	expect(restored.reason).toBe('busy');
	expect(restored.logLevel).toBe('WARN');
	expect(new Errors.Unavailable({ reason: 'no-payer' }).logLevel).toBe('ERROR');
	expect(new Errors.Unavailable({ reason: 'internal-error' }).logLevel).toBe('ERROR');

	await expect(Errors.Unavailable.fromJSON({ ...body, reason: 'because' })).rejects.toThrow('missing or unknown reason');
	await expect(Errors.Unavailable.fromJSON({ ...body, published: true })).rejects.toThrow('published must be false');
	await expect(Errors.Unavailable.fromJSON({ ...body, published: undefined })).rejects.toThrow('published must be false');
});

/* Leave a vote on the account of `snapshot`, as a publish whose fee is not paid does */
async function lockAccount(harness: SponsorEnv, account: Account, snapshot: string[]): Promise<void> {
	try {
		await harness.env.client.transmit(snapshot.map(function(entry) {
			return(new KeetaNet.lib.Block(entry));
		}), {
			generateFeeBlock: async function() {
				throw(new Error('the fee is not paid'));
			}
		});
	} catch {
		/* Expected: the votes were given, nothing was published */
	}

	expect(await harness.env.client.getPendingBlock(account)).not.toBeNull();
}

function expectLocked(response: { status: number; json: unknown; }): void {
	expect(response.status).toBe(400);
	expect(response.json).toMatchObject({ ok: false, name: 'KeetaAnchorUserError' });
	const error = typeof response.json === 'object' && response.json !== null && 'error' in response.json ? String(response.json.error) : '';
	expect(error).toContain('LEDGER_SUCCESSOR_VOTE_EXISTS');
	expect(error).toContain('may be locked');
}

/* The status of a request made under Promise.allSettled, or how it failed */
async function statusOf(outcome: Promise<PromiseSettledResult<{ status: number; }>[]>): Promise<number | string> {
	const [settled] = await outcome;
	if (settled === undefined) {
		return('missing');
	}

	if (settled.status === 'rejected') {
		return(`rejected: ${String(settled.reason)}`);
	}

	return(settled.value.status);
}

async function waitUntil(check: () => boolean, label: string): Promise<void> {
	const start = Date.now();
	while (!check()) {
		if (Date.now() - start > 30_000) {
			throw(new Error(`Timed out waiting for ${label}`));
		}
		await sleep(5);
	}
}

/*
 * Hold the next publish of the server inside `transmit` until the gate is
 * opened. The forwarded call goes to the unwatched method.
 */
function holdNextPublish(harness: SponsorEnv): { entered: Promise<void>; open: () => void; } {
	const entered = deferred();
	const gate = deferred();
	const realTransmit = KeetaNet.Client.prototype.transmit.bind(harness.env.client);
	harness.transmitSpy.mockImplementationOnce(async function(blocks, options) {
		entered.resolve();
		await gate.promise;
		return(await realTransmit(blocks, options));
	});

	return({ entered: entered.promise, open: gate.resolve });
}

test('T31a: a sponsored request for a locked account is a 400 that says so; the payer pays nothing and stays in use', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const otherUser = await harness.newUser();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const otherBlocks = await harness.sendSnapshot(user.userClient, recipient, AMOUNT + 1n);
	const otherUserSnapshot = await harness.sendSnapshot(otherUser.userClient, recipient);
	await lockAccount(harness, user.account, snapshot);
	const payerBefore = await harness.balance(payer);

	/* The same blocks, and other blocks on the same head */
	for (const blocks of [snapshot, otherBlocks]) {
		expectLocked(await sponsorRequest(server, user.account, blocks));
	}

	expect(await harness.balance(payer)).toBe(payerBefore);
	expect(await harness.env.client.getPendingBlock(payer)).toBeNull();
	expect(server.payerStatus()).toEqual([{ account: keyOf(payer), retired: false }]);

	const next = await sponsorRequest(server, otherUser.account, otherUserSnapshot);
	expect(next.status).toBe(200);
	expect(next.json).toMatchObject({ feeAccount: keyOf(payer) });
}, 60_000);

test('T31b: another ledger refusal before the fee callback stays a 500', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const elsewhere = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();
	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const payerBefore = await harness.balance(payer);

	/* The user's head moves inside the publish: the user sends self-paid first */
	const realTransmit = KeetaNet.Client.prototype.transmit.bind(harness.env.client);
	harness.transmitSpy.mockImplementationOnce(async function(blocks, options) {
		await user.userClient.send(elsewhere, 1n, harness.base);
		return(await realTransmit(blocks, options));
	});

	const response = await sponsorRequest(server, user.account, snapshot);
	expectInternalError(response);
	expect(response.text).not.toContain('LEDGER_');
	expect(await harness.balance(elsewhere)).toBe(1n);
	expect(await harness.balance(payer)).toBe(payerBefore);
}, 60_000);

test('T31c: a failed publish on a fee-free network stays a 500', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();
	harness.env.fees.disable();
	const snapshot = await harness.sendSnapshot(user.userClient, recipient);

	harness.transmitSpy.mockRejectedValueOnce(new Error('a plain failure of the publish'));
	expectInternalError(await sponsorRequest(server, user.account, snapshot));
}, 60_000);

test('T31d: a locked account on a fee-free network gets the same 400', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();
	const snapshot = await harness.sendSnapshot(user.userClient, recipient);

	await lockAccount(harness, user.account, snapshot);
	harness.env.fees.disable();
	expectLocked(await sponsorRequest(server, user.account, snapshot));
	expect(server.payerStatus()).toEqual([{ account: keyOf(payer), retired: false }]);
}, 60_000);

test('T31e: LEDGER_SUCCESSOR_VOTE_EXISTS after the fee callback stays the fixed 500 and runs the payer check', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const otherUser = await harness.newUser();
	const throwaway = await harness.newUser();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer] });
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();
	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const otherSnapshot = await harness.sendSnapshot(otherUser.userClient, recipient);

	/* A real error of that kind: new blocks of an account that already holds a vote */
	const lockedSnapshot = await harness.sendSnapshot(throwaway.userClient, recipient);
	const newBlocks = await harness.sendSnapshot(throwaway.userClient, recipient, AMOUNT + 1n);
	await lockAccount(harness, throwaway.account, lockedSnapshot);
	let voteExists: unknown;
	try {
		await harness.env.client.transmit(newBlocks.map(function(entry) {
			return(new KeetaNet.lib.Block(entry));
		}));
	} catch (error) {
		voteExists = error;
	}
	expect(KeetaNet.lib.Error.isInstance(voteExists) ? voteExists.code : voteExists).toBe('LEDGER_SUCCESSOR_VOTE_EXISTS');

	/* The real fee callback runs to completion; then that error is thrown from it */
	const realTransmit = KeetaNet.Client.prototype.transmit.bind(harness.env.client);
	let feeBlockMade = false;
	const transmitErrors: unknown[] = [];
	harness.transmitSpy.mockImplementationOnce(async function(blocks, options) {
		const generateFeeBlock = options?.generateFeeBlock;
		if (generateFeeBlock === undefined) {
			throw(new Error('internal error: no fee callback'));
		}

		try {
			return(await realTransmit(blocks, {
				...options,
				generateFeeBlock: async function(staple, feeOptions) {
					await generateFeeBlock(staple, feeOptions);
					feeBlockMade = true;
					throw(voteExists);
				}
			}));
		} catch (error) {
			transmitErrors.push(error);
			throw(error);
		}
	});
	const pendingSpy = vi.spyOn(harness.env.client, 'getPendingBlock');

	let response: { status: number; json: unknown; text: string; };
	let pendingReads: Parameters<typeof harness.env.client.getPendingBlock>[];
	try {
		response = await sponsorRequest(server, user.account, snapshot);
	} finally {
		pendingReads = [...pendingSpy.mock.calls];
		pendingSpy.mockRestore();
	}
	expectInternalError(response);
	expect(response.text).not.toContain('LEDGER_SUCCESSOR_VOTE_EXISTS');
	expect(feeBlockMade).toBe(true);
	/* The server saw that very error, after its fee callback was entered */
	expect(transmitErrors).toHaveLength(1);
	expect(transmitErrors[0]).toBe(voteExists);

	/* The pending read ran for the payer's account, and the payer was not retired */
	expect(pendingReads.filter(function([account]) {
		return(KeetaNet.lib.Account.toAccount(account).comparePublicKey(payer));
	})).toHaveLength(1);
	expect(server.payerStatus()).toEqual([{ account: keyOf(payer), retired: false }]);

	const next = await sponsorRequest(server, otherUser.account, otherSnapshot);
	expect(next.status).toBe(200);
	expect(next.json).toMatchObject({ feeAccount: keyOf(payer) });
}, 60_000);

test('T32a: a request beyond the queue limit is a 503 busy at once and publishes nothing', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const users: { account: Account; snapshot: string[]; }[] = [];
	for (let index = 0; index < 3; index++) {
		const user = await harness.newUser();
		users.push({ account: user.account, snapshot: await harness.sendSnapshot(user.userClient, newAccount()) });
	}
	const [first, second, third] = users;
	if (first === undefined || second === undefined || third === undefined) {
		throw(new Error('internal error: missing users'));
	}

	const { config } = sponsorConfig(harness, { payers: [payer] });
	config.feeSponsor.maxQueueLength = 1;
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();
	const thirdBefore = await harness.ledgerState([third.account]);

	const held = holdNextPublish(harness);
	const outcomes: Promise<PromiseSettledResult<{ status: number; json: unknown; text: string; }>[]>[] = [];
	try {
		outcomes.push(Promise.allSettled([sponsorRequest(server, first.account, first.snapshot)]));
		await within(held.entered, 30_000, 'the first publish to start');

		/* The second request waits for the payer once its quotes are in */
		const quoteSpy = vi.spyOn(harness.env.client, 'getVoteQuotes');
		try {
			outcomes.push(Promise.allSettled([sponsorRequest(server, second.account, second.snapshot)]));
			await waitUntil(function() {
				return(quoteSpy.mock.results.length >= 1);
			}, 'the quotes of the second request');
			await quoteSpy.mock.results[0]?.value;
			await new Promise<void>(function(resolve) {
				setImmediate(resolve);
			});
		} finally {
			quoteSpy.mockRestore();
		}

		expectUnavailable(await sponsorRequest(server, third.account, third.snapshot), 'busy');
	} finally {
		held.open();
	}

	for (const outcome of outcomes) {
		expect(await statusOf(outcome)).toBe(200);
	}
	expect(await harness.ledgerState([third.account])).toEqual(thirdBefore);
	expect(await harness.env.client.getPendingBlock(third.account)).toBeNull();
}, 60_000);

test('T32b: a request that waits for a payer past maxPreVoteMs is a 503 busy and is not published later', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const first = await harness.newUser();
	const second = await harness.newUser();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer] });
	config.feeSponsor.maxPreVoteMs = 1000;
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	const firstSnapshot = await harness.sendSnapshot(first.userClient, recipient);
	const secondSnapshot = await harness.sendSnapshot(second.userClient, recipient);
	const secondBefore = await harness.ledgerState([second.account]);

	const held = holdNextPublish(harness);
	let firstOutcome: Promise<PromiseSettledResult<{ status: number; json: unknown; text: string; }>[]>;
	let waited: { status: number; json: unknown; text: string; };
	let elapsed: number;
	let settledWhileQueued = true;
	try {
		firstOutcome = Promise.allSettled([sponsorRequest(server, first.account, firstSnapshot)]);
		await within(held.entered, 30_000, 'the first publish to start');

		/* The second request is in the queue once its quotes are in */
		const quoteSpy = vi.spyOn(harness.env.client, 'getVoteQuotes');
		let secondSettled = false;
		const start = performance.now();
		const secondRequest = sponsorRequest(server, second.account, secondSnapshot);
		const secondOutcome = Promise.allSettled([secondRequest.finally(function() {
			secondSettled = true;
		})]);
		try {
			await waitUntil(function() {
				return(quoteSpy.mock.results.length >= 1);
			}, 'the quotes of the second request');
			await quoteSpy.mock.results[0]?.value;
			await new Promise<void>(function(resolve) {
				setImmediate(resolve);
			});
			settledWhileQueued = secondSettled;
		} finally {
			quoteSpy.mockRestore();
		}

		const [secondResult] = await secondOutcome;
		elapsed = performance.now() - start;
		if (secondResult?.status !== 'fulfilled') {
			throw(new Error('internal error: the second request failed'));
		}
		waited = secondResult.value;
	} finally {
		held.open();
	}

	expect(settledWhileQueued).toBe(false);
	expectUnavailable(waited, 'busy');
	expect(elapsed).toBeGreaterThanOrEqual(900);
	expect(elapsed).toBeLessThan(10_000);

	expect(await statusOf(firstOutcome)).toBe(200);

	/* The payer was released: the request that gave up was not published after all */
	await settle();
	expect(await harness.ledgerState([second.account])).toEqual(secondBefore);
	expect(await harness.env.client.getPendingBlock(second.account)).toBeNull();

	const again = await sponsorRequest(server, second.account, secondSnapshot);
	expect(again.status).toBe(200);
}, 60_000);

test('T32c: a request held up in the policy past maxPreVoteMs is a 503 busy and publishes nothing', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, {
		payers: [payer],
		isSponsored: async function() {
			await sleep(400);
			return(true);
		}
	});
	config.feeSponsor.maxPreVoteMs = 300;
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();
	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const transmitsBefore = harness.transmitSpy.mock.calls.length;

	expectUnavailable(await sponsorRequest(server, user.account, snapshot), 'busy');
	expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBefore);
	expect(await harness.env.client.getPendingBlock(user.account)).toBeNull();
}, 60_000);

test('T32d: a request held up in the last read before the publish is a 503 busy; both reservations are released', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const { config } = sponsorConfig(harness, { payers: [payer] });
	config.feeSponsor.maxPreVoteMs = 1000;
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();
	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const transmitsBefore = harness.transmitSpy.mock.calls.length;

	/* The payer's balance read is reached, and answers only after the deadline */
	const entered = deferred();
	const realGetBalance = KeetaNet.Client.prototype.getBalance.bind(harness.env.client);
	const balanceSpy = vi.spyOn(harness.env.client, 'getBalance').mockImplementationOnce(async function(...args) {
		entered.resolve();
		await sleep(1300);
		return(await realGetBalance(...args));
	});
	try {
		const outcome = Promise.allSettled([sponsorRequest(server, user.account, snapshot)]);
		await within(entered.promise, 30_000, 'the balance read of the payer');
		const [settled] = await outcome;
		if (settled?.status !== 'fulfilled') {
			throw(new Error('internal error: the request failed'));
		}
		expectUnavailable(settled.value, 'busy');
	} finally {
		balanceSpy.mockRestore();
	}
	expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBefore);
	expect(await harness.env.client.getPendingBlock(user.account)).toBeNull();

	const again = await sponsorRequest(server, user.account, snapshot);
	expect(again.status).toBe(200);
	expect(again.json).toMatchObject({ feeAccount: keyOf(payer) });
}, 60_000);

function blocksHashOf(response: { json: unknown; }): string {
	return(typeof response.json === 'object' && response.json !== null && 'blocksHash' in response.json ? String(response.json.blocksHash) : '');
}

test('T33a: the hook gets the amounts of the fee block', async function() {
	const harness = await makeEnv({ fee: 5n });
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const records: KeetaFeeSponsorAnchorPublishRecord[] = [];
	const { config } = sponsorConfig(harness, { payers: [payer] });
	config.feeSponsor.onPublished = function(record) {
		records.push(record);
	};
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();
	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const payerBefore = await harness.balance(payer);

	const response = await sponsorRequest(server, user.account, snapshot);
	expect(response.status).toBe(200);
	expect(records).toEqual([{
		account: keyOf(user.account),
		blockHashes: hashesOf(snapshot),
		blocksHash: blocksHashOf(response),
		feeAccount: keyOf(payer),
		fees: [{ token: keyOf(harness.base), amount: 5n }]
	}]);
	expect(payerBefore - await harness.balance(payer)).toBe(5n);

	/* A payer without base token pays in the other token */
	const { other, budgets } = await twoTokenSetup(harness);
	const otherPayer = await harness.newPayer(0n);
	await giveToken(harness, other, otherPayer, 100n);
	const otherUser = await harness.newUser();
	const otherRecords: KeetaFeeSponsorAnchorPublishRecord[] = [];
	const otherConfig = sponsorConfig(harness, { payers: [otherPayer], feeTokenBudgets: budgets }).config;
	otherConfig.feeSponsor.onPublished = function(record) {
		otherRecords.push(record);
	};
	await using otherServer = new KeetaNetFeeSponsorAnchorHTTPServer(otherConfig);
	await otherServer.start();
	const otherSnapshot = await harness.sendSnapshot(otherUser.userClient, recipient);

	const otherResponse = await sponsorRequest(otherServer, otherUser.account, otherSnapshot);
	expect(otherResponse.status).toBe(200);
	expect(otherRecords).toEqual([{
		account: keyOf(otherUser.account),
		blockHashes: hashesOf(otherSnapshot),
		blocksHash: blocksHashOf(otherResponse),
		feeAccount: keyOf(otherPayer),
		fees: [{ token: keyOf(other), amount: 3n }]
	}]);
	expect(await harness.env.client.getBalance(otherPayer, other)).toBe(97n);
}, 60_000);

test('T33b: without a fee the record names no payer and no amounts', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const records: KeetaFeeSponsorAnchorPublishRecord[] = [];
	const { config } = sponsorConfig(harness, { payers: [payer] });
	config.feeSponsor.onPublished = function(record) {
		records.push(record);
	};
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();
	harness.env.fees.disable();
	const snapshot = await harness.sendSnapshot(user.userClient, recipient);

	const response = await sponsorRequest(server, user.account, snapshot);
	expect(response.status).toBe(200);
	expect(records).toEqual([{
		account: keyOf(user.account),
		blockHashes: hashesOf(snapshot),
		blocksHash: blocksHashOf(response),
		feeAccount: null,
		fees: []
	}]);
}, 60_000);

test('T33c: a hook that throws, rejects, never settles or changes its record changes nothing', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const recipient = newAccount();
	const recorder = recordingLogger();
	let mode: 'throw' | 'reject' | 'never' | 'mutate' | 'record' = 'record';
	const records: KeetaFeeSponsorAnchorPublishRecord[] = [];
	const { config } = sponsorConfig(harness, { payers: [payer] });
	config.logger = recorder.logger;
	config.feeSponsor.onPublished = function(record) {
		switch (mode) {
			case 'throw':
				throw(new Error('the hook throws 5d21'));
			case 'reject':
				return(Promise.reject(new Error('the hook rejects 9b04')));
			case 'never':
				return(new Promise<void>(function() {
					/* Never settles */
				}));
			case 'mutate':
				record.account = '';
				record.blockHashes.splice(0, record.blockHashes.length, 'changed');
				record.blocksHash = '';
				record.feeAccount = null;
				record.fees.splice(0);
				return(undefined);
			case 'record':
				records.push(record);
				return(undefined);
		}
	};
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	for (const badMode of ['throw', 'reject', 'never', 'mutate'] as const) {
		const user = await harness.newUser();
		const next = await harness.newUser();
		const snapshot = await harness.sendSnapshot(user.userClient, recipient);
		const nextSnapshot = await harness.sendSnapshot(next.userClient, recipient);

		mode = badMode;
		const response = await sponsorRequest(server, user.account, snapshot);
		expect({ badMode, status: response.status }).toEqual({ badMode, status: 200 });
		const staple = await harness.env.client.getVoteStaple(hashesOf(snapshot)[0] ?? '');
		expect({ badMode, json: response.json }).toEqual({ badMode, json: {
			ok: true,
			published: true,
			feeAccount: keyOf(payer),
			blocksHash: staple?.blocksHash.toString()
		}});

		mode = 'record';
		records.splice(0);
		const nextResponse = await sponsorRequest(server, next.account, nextSnapshot);
		expect(nextResponse.status).toBe(200);
		expect(nextResponse.json).toMatchObject({ feeAccount: keyOf(payer) });
		expect(records).toEqual([{
			account: keyOf(next.account),
			blockHashes: hashesOf(nextSnapshot),
			blocksHash: blocksHashOf(nextResponse),
			feeAccount: keyOf(payer),
			fees: [{ token: keyOf(harness.base), amount: 1n }]
		}]);
	}

	await settle();
	const errors = recorder.lines('error');
	expect(errors.filter(function(line) {
		return(line.includes('onPublished failed:') && line.includes('the hook throws 5d21'));
	})).toHaveLength(1);
	expect(errors.filter(function(line) {
		return(line.includes('onPublished rejected:') && line.includes('the hook rejects 9b04'));
	})).toHaveLength(1);
}, 60_000);

test('T33d: the hook is not called without a publish', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const recipient = newAccount();
	let allowed = true;
	let hookCalls = 0;
	const { config } = sponsorConfig(harness, {
		payers: [payer],
		isSponsored: async function() {
			return(allowed);
		}
	});
	config.feeSponsor.onPublished = function() {
		hookCalls++;
	};
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();
	const user = await harness.newUser();
	const snapshot = await harness.sendSnapshot(user.userClient, recipient);

	/* A refusal */
	allowed = false;
	expect((await sponsorRequest(server, user.account, snapshot)).status).toBe(403);
	allowed = true;

	/* A 503 */
	const quoteSpy = vi.spyOn(harness.env.client, 'getVoteQuotes').mockRejectedValueOnce(new Error('quotes unavailable'));
	try {
		expectUnavailable(await sponsorRequest(server, user.account, snapshot), 'internal-error');
	} finally {
		quoteSpy.mockRestore();
	}

	/* A failed publish */
	harness.transmitSpy.mockRejectedValueOnce(new Error('a plain failure of the publish'));
	expectInternalError(await sponsorRequest(server, user.account, snapshot));

	await settle();
	expect(hookCalls).toBe(0);

	/* The hook itself works */
	expect((await sponsorRequest(server, user.account, snapshot)).status).toBe(200);
	expect(hookCalls).toBe(1);
}, 60_000);

test('T33e: the log lines of a request name its account, its first block and, once held, its payer', async function() {
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const user = await harness.newUser();
	const recipient = newAccount();
	const recorder = recordingLogger();
	const { config } = sponsorConfig(harness, { payers: [payer] });
	config.logger = recorder.logger;
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	/* A refusal at the quote step */
	const overspend = await harness.sendSnapshot(user.userClient, recipient, 1_000_000n);
	expect((await sponsorRequest(server, user.account, overspend)).status).toBe(400);
	const overspendContext = `account ${keyOf(user.account)} block ${hashesOf(overspend)[0]}`;
	expect(recorder.lines('info').filter(function(line) {
		return(line.includes('refused the blocks of a request at the quote step') && line.includes(overspendContext));
	})).toHaveLength(1);

	/* A failed publish */
	const snapshot = await harness.sendSnapshot(user.userClient, recipient);
	const context = `account ${keyOf(user.account)} block ${hashesOf(snapshot)[0]}`;
	harness.transmitSpy.mockRejectedValueOnce(new Error('a plain failure of the publish'));
	expectInternalError(await sponsorRequest(server, user.account, snapshot));
	expect(recorder.lines('error').filter(function(line) {
		return(line.includes('Publishing the sponsored staple failed') && line.includes(`${context} payer ${keyOf(payer)}`));
	})).toHaveLength(1);

	/* The success line names the fee */
	expect((await sponsorRequest(server, user.account, snapshot)).status).toBe(200);
	expect(recorder.lines('info').filter(function(line) {
		return(line.includes('Published a sponsored staple') && line.includes(context) && line.includes(`fees 1 ${keyOf(harness.base)}`));
	})).toHaveLength(1);
}, 60_000);

test('T37: with requireCertificateChain, only an account with a certificate of an accepted issuer is sponsored; a refusal does not use up the nonce', async function() {
	const DAY_MS = 1000 * 60 * 60 * 24;
	const ADD = KeetaNet.lib.Block.AdjustMethod.ADD;
	const harness = await makeEnv();
	const payer = await harness.newPayer();
	const recipient = newAccount();

	const trustedRootAccount = newAccount();
	const trustedRoot = await buildCert({ issuer: trustedRootAccount, subject: trustedRootAccount, serial: 1, validForMs: DAY_MS * 365 });
	const { config, policyCalls } = sponsorConfig(harness, { payers: [payer] });
	config.requireCertificateChain = { trustedIssuers: [trustedRoot], client: harness.env.client };
	await using server = new KeetaNetFeeSponsorAnchorHTTPServer(config);
	await server.start();

	expect((await server.serviceMetadata()).acceptedIssuerDNs).toEqual([trustedRoot.subjectDN]);

	/* No certificate on the account */
	const noCertificate = await harness.newUser();
	const noCertificateSnapshot = await harness.sendSnapshot(noCertificate.userClient, recipient);
	const transmitsBeforeMissing = harness.transmitSpy.mock.calls.length;
	const missing = await sponsorRequest(server, noCertificate.account, noCertificateSnapshot);
	expect(missing.status).toBe(401);
	expect(missing.json).toMatchObject({ ok: false, name: 'KeetaAnchorCertificateRequiredError', data: { kind: 'missing', acceptedIssuers: [trustedRoot.subjectDN] }});
	expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBeforeMissing);

	/* A certificate from an issuer that is not accepted */
	const untrusted = await harness.newUser();
	const untrustedChain = await buildChain({ rootIssuer: newAccount(), leafSubject: untrusted.account });
	await harness.clientFor(untrusted.account).modifyCertificate(ADD, untrustedChain.leaf, null);
	const untrustedSnapshot = await harness.sendSnapshot(untrusted.userClient, recipient);
	const untrustedBefore = await harness.ledgerState([untrusted.account, payer, recipient]);
	const transmitsBeforeUntrusted = harness.transmitSpy.mock.calls.length;
	const refused = await sponsorRequest(server, untrusted.account, untrustedSnapshot);
	expect(refused.status).toBe(403);
	expect(refused.json).toMatchObject({ ok: false, name: 'KeetaAnchorCertificateRequiredError', data: { kind: 'untrusted' }});
	expect(harness.transmitSpy.mock.calls.length).toBe(transmitsBeforeUntrusted);
	expect(await harness.ledgerState([untrusted.account, payer, recipient])).toEqual(untrustedBefore);

	/* In both refused cases neither the policy nor the publish ran */
	expect(policyCalls).toEqual([]);
	expect(await harness.env.client.getPendingBlock(noCertificate.account)).toBeNull();
	expect(await harness.env.client.getPendingBlock(untrusted.account)).toBeNull();

	/* A certificate from the accepted issuer */
	const trusted = await harness.newUser();
	const trustedLeaf = await buildCert({ issuer: trustedRootAccount, subject: trusted.account, issuerDN: trustedRoot.subjectDN, serial: 2, validForMs: DAY_MS });
	await harness.clientFor(trusted.account).modifyCertificate(ADD, trustedLeaf, null);
	const trustedSnapshot = await harness.sendSnapshot(trusted.userClient, recipient);
	const payerBefore = await harness.balance(payer);
	const accepted = await sponsorRequest(server, trusted.account, trustedSnapshot);
	expect(accepted.status).toBe(200);
	expect(accepted.json).toMatchObject({ ok: true, published: true, feeAccount: keyOf(payer) });
	expect(await harness.balance(payer)).toBe(payerBefore - 1n);
	expect(policyCalls).toHaveLength(1);

	/*
	 * The nonce order: one signed request, refused while the account has
	 * no certificate, accepted once the certificate is published, and
	 * refused when sent a third time. The certificate block is built
	 * first and published in between; the sponsored block follows it.
	 */
	const user = await harness.newUser();
	const leaf = await buildCert({ issuer: trustedRootAccount, subject: user.account, issuerDN: trustedRoot.subjectDN, serial: 3, validForMs: DAY_MS });
	const certificateBuilder = harness.clientFor(user.account).initBuilder();
	certificateBuilder.modifyCertificate(ADD, leaf, null);
	const certificateBlock = (await certificateBuilder.computeBlocks()).blocks[0];
	if (certificateBlock === undefined) {
		throw(new Error('internal error: no certificate block'));
	}
	const sendBlock = await buildBlock(harness, { account: user.account, previous: certificateBlock.hash.toString(), to: recipient });
	const url = sponsorURL(server);
	const wire = JSON.stringify(await signedBody(url, user.account, encodeBlocks([sendBlock])));

	const first = await post(url, wire);
	expect(first.status).toBe(401);
	expect(first.json).toMatchObject({ name: 'KeetaAnchorCertificateRequiredError', data: { kind: 'missing' }});

	harness.env.fees.disable();
	try {
		await harness.env.client.transmit([certificateBlock]);
	} finally {
		harness.env.fees.enable();
	}
	expect((await harness.env.client.getHeadBlock(user.account))?.hash.toString()).toBe(certificateBlock.hash.toString());

	const second = await post(url, wire);
	expect(second.status).toBe(200);
	expect(second.json).toMatchObject({ ok: true, published: true, feeAccount: keyOf(payer) });

	expectUserError(await post(url, wire), /nonce was already used/);
	expect(policyCalls).toHaveLength(2);
}, 120_000);
