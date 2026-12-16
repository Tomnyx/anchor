import * as KeetaNet from '@keetanetwork/keetanet-client';
import type { GenericAccount, TokenAddress } from '@keetanetwork/keetanet-client/lib/account.js';
import type * as KeetaAnchorHTTPServer from '../../lib/http-server/index.js';
import type { KeetaAnchorMetadataServerConfig } from '../../lib/anchor-metadata-server.js';
import { KeetaAnchorMetadataServer } from '../../lib/anchor-metadata-server.js';
import type { ServiceMetadata, ServiceMetadataAuthenticationType } from '../../lib/resolver.ts';
import { KeetaAnchorUserError, KeetaAnchorUserValidationError } from '../../lib/error.js';
import { verifyBodyAuth } from '../../lib/http-server/common.js';
import { verifyRequestSignature } from '../../lib/http-server/request-signing.js';
import { Buffer, decodeBase64Strict } from '../../lib/utils/buffer.js';
import type {
	KeetaFeeSponsorAnchorSponsorResponseJSON,
	KeetaNetAccount,
	KeetaNetBlock,
	QuotedFee
} from './common.js';
import { Errors, getFeeSponsorSponsorSignable, requiredQuotedFees } from './common.js';
import { assertKeetaFeeSponsorAnchorSponsorRequestJSON } from './common.server.generated.js';
import { PayerPool, PayerPoolError } from './payer-pool.js';

export type { QuotedFee, QuotedFeeAlternative } from './common.js';

type FeeSponsorServiceMetadata = NonNullable<ServiceMetadata['services']['feeSponsor']>[string];

/**
 * Most blocks in one request when the configuration sets no limit
 */
const DEFAULT_MAX_BLOCKS = 10;

/**
 * Most requests waiting for a payer when the configuration sets no limit
 */
const DEFAULT_MAX_QUEUE_LENGTH = 100;

/**
 * Time before the publish step when the configuration sets no limit:
 * half the client's default timeout
 */
const DEFAULT_MAX_PRE_VOTE_MS = 15_000;

/**
 * Upper limit for `maxPreVoteMs`: blocks older than this get no vote
 */
const MAX_PRE_VOTE_MS_LIMIT = 300_000;

const LOG_SOURCE = 'KeetaFeeSponsorAnchorHTTPServer';

const LOCKED_ACCOUNT_MESSAGE = 'The network refused to vote on the blocks: LEDGER_SUCCESSOR_VOTE_EXISTS. ' +
	'A representative already holds a vote for this account, so the account may be locked. ' +
	'This request published nothing. Check the account and recover it, or wait until the vote has ended.';

/**
 * What the sponsor reports for a publish that the library reported as
 * done. It holds only strings and bigints.
 */
export interface KeetaFeeSponsorAnchorPublishRecord {
	/** Public key of the sponsored account */
	account: string;
	/** Hashes of the caller's blocks, in request order */
	blockHashes: string[];
	blocksHash: string;
	/** Public key of the payer, or null when the staple has no fee block */
	feeAccount: string | null;
	/** The amounts of the fee block, one entry per token (public key). Empty without a fee block. */
	fees: { token: string; amount: bigint; }[];
}

export interface KeetaAnchorFeeSponsorServerConfig extends KeetaAnchorMetadataServerConfig {
	/**
	 * The network client used to read the ledger and to publish
	 */
	client: { client: KeetaNet.Client; network: bigint; networkAlias: typeof KeetaNet.Client.Config.networksArray[number] } | KeetaNet.UserClient;

	feeSponsor: {
		/**
		 * Accounts that pay the fees. At least one, each with a private
		 * key, no account twice. They must be used by this server
		 * instance only: each fee block extends its payer's head, so two
		 * processes paying from one account would break each other's
		 * fee blocks.
		 */
		payers: KeetaNetAccount[];

		/**
		 * Decides whether this request is paid for. Called after the
		 * request is authenticated and its blocks are validated, and
		 * before any vote is requested. Only a literal `true` lets the
		 * request go on. `false` refuses it (403). Anything else
		 * (including a throw) is an internal error, answered with a 503
		 * that says nothing was published.
		 */
		isSponsored: (input: { account: KeetaNetAccount; blocks: KeetaNetBlock[] }) => Promise<boolean>;

		/**
		 * The most one request may cost, per fee token. Required and not
		 * empty: an empty map would mean "no cap" to the fee block builder.
		 * The fee block of a payer is built from these budgets capped by
		 * that payer's balances.
		 */
		feeTokenBudgets: Map<TokenAddress, bigint>;

		/**
		 * Most blocks in one request. Default 10.
		 */
		maxBlocks?: number;

		/**
		 * Most requests that may be waiting for a payer. A request beyond
		 * it is answered 503 `busy`. 0 means never wait. A whole number
		 * from 0. Default 100.
		 */
		maxQueueLength?: number;

		/**
		 * Time in milliseconds, from the start of a request's handler,
		 * after which the server does not call `transmit` for it. Inside
		 * that call the library may still wait before the vote request
		 * leaves. A request still running at the deadline is answered 503
		 * `busy`, unless it ends another way first (a policy that answers
		 * `false` late still gives its 403). Nothing is interrupted: a
		 * stalled policy or read still runs until it returns. A finite
		 * number above 0 and at most 300 000. Default 15 000.
		 */
		maxPreVoteMs?: number;

		/**
		 * Called once for every request answered 200, after the
		 * publish. The record describes a publish that the library
		 * reported as done, with the amounts of the fee block that was
		 * sent. That flag is not proof of settlement: reconcile against
		 * the history of the payer accounts on the ledger. This is a
		 * notification, not a ledger: a crash between the publish and
		 * the call loses it.
		 *
		 * The hook runs in the server process and is not awaited. A
		 * throw or a rejection is logged. Synchronous work in it delays
		 * this answer and everything else the server does.
		 */
		onPublished?: (record: KeetaFeeSponsorAnchorPublishRecord) => void | Promise<void>;
	};
}

/**
 * Whether the fees named in `quotes` can be paid within `budgets`.
 *
 * This follows the rule `UserClientBuilder.computeFeeBlock` uses for
 * `feeTokenBudgets`: per quote, the alternatives whose token is listed and
 * still covers the amount, base token first and then the other tokens in
 * map order. The quotes with the fewest such alternatives are served
 * first, each from the first alternative that still fits. A quote without
 * a fee needs nothing. A quote with no alternative left does not fit.
 */
export function quotedFeesFitBudgets(quotes: readonly QuotedFee[], budgets: ReadonlyMap<TokenAddress, bigint>, baseToken: TokenAddress): boolean {
	const baseTokenKey = baseToken.publicKeyString.get();

	const remaining = new Map<string, bigint>();
	for (const [token, budget] of budgets) {
		remaining.set(token.publicKeyString.get(), budget);
	}

	const orderedTokenKeys: string[] = [];
	if (remaining.has(baseTokenKey)) {
		orderedTokenKeys.push(baseTokenKey);
	}
	for (const tokenKey of remaining.keys()) {
		if (tokenKey !== baseTokenKey) {
			orderedTokenKeys.push(tokenKey);
		}
	}

	const candidates: { tokenKey: string; amount: bigint; }[][] = [];
	for (const quote of quotes) {
		const fees = requiredQuotedFees(quote);
		if (fees === undefined) {
			continue;
		}

		const affordable: { tokenKey: string; amount: bigint; }[] = [];
		for (const tokenKey of orderedTokenKeys) {
			const fee = fees.find(function(check) {
				return((check.token ?? baseToken).publicKeyString.get() === tokenKey);
			});

			if (fee !== undefined && (remaining.get(tokenKey) ?? 0n) >= fee.amount) {
				affordable.push({ tokenKey, amount: fee.amount });
			}
		}

		candidates.push(affordable);
	}

	candidates.sort(function(a, b) {
		return(a.length - b.length);
	});

	for (const affordable of candidates) {
		let paid = false;
		for (const { tokenKey, amount } of affordable) {
			const left = remaining.get(tokenKey) ?? 0n;
			if (left >= amount) {
				remaining.set(tokenKey, left - amount);
				paid = true;
				break;
			}
		}

		if (!paid) {
			return(false);
		}
	}

	return(true);
}

/**
 * Run a typia assertion on user-supplied input, turning a type guard
 * failure into a {@link KeetaAnchorUserValidationError} so the server
 * answers 400 with the offending field instead of 500.
 */
function assertUserInput<T>(assert: (input: unknown) => T, input: unknown): T {
	try {
		return(assert(input));
	} catch (error) {
		if (KeetaAnchorUserValidationError.isTypeGuardErrorLike(error)) {
			throw(KeetaAnchorUserValidationError.fromTypeGuardError(error));
		}

		throw(error);
	}
}

function fieldError(path: string, message: string, receivedValue?: unknown): KeetaAnchorUserValidationError {
	return(new KeetaAnchorUserValidationError({
		fields: [
			{ path, message, receivedValue }
		]
	}, `${message} (${path})`));
}

/**
 * Whether `block` can be published on top of `headHash`, the hash of its
 * account's head block (null when the account has no blocks): it must
 * extend the head, or open the account.
 */
function blockExtendsHead(headHash: InstanceType<typeof KeetaNet.lib.Block.Hash> | null, block: KeetaNetBlock): boolean {
	if (headHash === null) {
		return(block['$opening']);
	}

	return(headHash.compare(block.previous));
}

/**
 * Parse fresh block objects from their base64 encodings. Every use of the
 * blocks parses its own objects, so nothing that one use does to its
 * objects (such as `transmit` appending a fee block) reaches another.
 */
function parseBlocks(snapshot: readonly string[]): KeetaNetBlock[] {
	return(snapshot.map(function(entry) {
		return(new KeetaNet.lib.Block(entry));
	}));
}

interface FeePayer {
	account: KeetaNetAccount;
	userClient: KeetaNet.UserClient;
}

type FeeBlock = Awaited<ReturnType<ReturnType<KeetaNet.UserClient['initBuilder']>['computeFeeBlock']>>;

/**
 * The amounts of a fee block, per token (public key), in the order the
 * tokens first appear
 */
function feeBlockAmounts(feeBlock: FeeBlock): Map<string, bigint> {
	const amounts = new Map<string, bigint>();
	for (const operation of feeBlock.operations) {
		if (operation.type === KeetaNet.lib.Block.OperationType.SEND) {
			const token = operation.token.publicKeyString.get();
			amounts.set(token, (amounts.get(token) ?? 0n) + operation.amount);
		}
	}

	return(amounts);
}

function feeAmountsText(amounts: ReadonlyMap<string, bigint>): string {
	if (amounts.size === 0) {
		return('none');
	}

	return([...amounts].map(function([token, amount]) {
		return(`${amount} ${token}`);
	}).join(', '));
}

export class KeetaNetFeeSponsorAnchorHTTPServer extends KeetaAnchorMetadataServer<FeeSponsorServiceMetadata, KeetaAnchorFeeSponsorServerConfig> {
	readonly #client: KeetaNet.Client;
	readonly #network: bigint;
	readonly #baseToken: TokenAddress;
	readonly #payerAccounts: KeetaNetAccount[];
	readonly #pool: PayerPool<FeePayer>;
	readonly #isSponsored: KeetaAnchorFeeSponsorServerConfig['feeSponsor']['isSponsored'];
	readonly #feeTokenBudgets: Map<TokenAddress, bigint>;
	readonly #maxBlocks: number;
	readonly #maxQueueLength: number;
	readonly #maxPreVoteMs: number;
	readonly #onPublished: KeetaAnchorFeeSponsorServerConfig['feeSponsor']['onPublished'];
	/* Public keys of the accounts that have a sponsored request under way */
	readonly #inProgress = new Set<string>();
	/* Public keys of the payers taken out of the pool */
	readonly #retiredPayers = new Set<string>();

	constructor(config: KeetaAnchorFeeSponsorServerConfig) {
		super(config);

		const sponsorConfig = config.feeSponsor;

		const payers = sponsorConfig.payers;
		if (payers.length === 0) {
			throw(new Error('feeSponsor.payers must list at least one account'));
		}

		const seenPayers = new Set<string>();
		for (const payer of payers) {
			if (!payer.hasPrivateKey) {
				throw(new Error(`feeSponsor.payers: account ${payer.publicKeyString.get()} has no private key`));
			}

			const key = payer.publicKeyString.get();
			if (seenPayers.has(key)) {
				throw(new Error(`feeSponsor.payers: account ${key} is listed more than once`));
			}
			seenPayers.add(key);
		}

		const budgets = new Map(sponsorConfig.feeTokenBudgets);
		if (budgets.size === 0) {
			throw(new Error('feeSponsor.feeTokenBudgets must list at least one token'));
		}

		const seenTokens = new Set<string>();
		for (const [token, budget] of budgets) {
			if (budget <= 0n) {
				throw(new Error(`feeSponsor.feeTokenBudgets: the budget for ${token.publicKeyString.get()} must be above zero`));
			}

			const key = token.publicKeyString.get();
			if (seenTokens.has(key)) {
				throw(new Error(`feeSponsor.feeTokenBudgets: token ${key} is listed more than once`));
			}
			seenTokens.add(key);
		}

		const maxBlocks = sponsorConfig.maxBlocks ?? DEFAULT_MAX_BLOCKS;
		if (!Number.isInteger(maxBlocks) || maxBlocks < 1) {
			throw(new Error('feeSponsor.maxBlocks must be a whole number of at least 1'));
		}

		const maxQueueLength = sponsorConfig.maxQueueLength ?? DEFAULT_MAX_QUEUE_LENGTH;
		if (!Number.isInteger(maxQueueLength) || maxQueueLength < 0) {
			throw(new Error('feeSponsor.maxQueueLength must be a whole number of at least 0'));
		}

		const maxPreVoteMs = sponsorConfig.maxPreVoteMs ?? DEFAULT_MAX_PRE_VOTE_MS;
		if (!Number.isFinite(maxPreVoteMs) || maxPreVoteMs <= 0 || maxPreVoteMs > MAX_PRE_VOTE_MS_LIMIT) {
			throw(new Error(`feeSponsor.maxPreVoteMs must be a finite number above 0 and at most ${MAX_PRE_VOTE_MS_LIMIT}`));
		}

		let networkAlias: typeof KeetaNet.Client.Config.networksArray[number];
		if (KeetaNet.UserClient.isInstance(config.client)) {
			this.#client = config.client.client;
			this.#network = config.client.network;
			networkAlias = config.client.config.networkAlias;
		} else {
			this.#client = config.client.client;
			this.#network = config.client.network;
			networkAlias = config.client.networkAlias;
		}

		this.#baseToken = KeetaNet.lib.Account.generateBaseAddresses(this.#network).baseToken;
		this.#payerAccounts = [...payers];
		this.#pool = new PayerPool(payers.map((account) => {
			return({
				account,
				userClient: new KeetaNet.UserClient({
					client: this.#client,
					network: this.#network,
					networkAlias: networkAlias,
					signer: account.assertAccount(),
					usePublishAid: false
				})
			});
		}));
		this.#isSponsored = sponsorConfig.isSponsored;
		this.#feeTokenBudgets = budgets;
		this.#maxBlocks = maxBlocks;
		this.#maxQueueLength = maxQueueLength;
		this.#maxPreVoteMs = maxPreVoteMs;
		this.#onPublished = sponsorConfig.onPublished;
	}

	/**
	 * The payers in configuration order, and whether each was taken out
	 * of the pool. A payer is taken out when it may hold a pending block
	 * after a failed publish. It stays out until the process is restarted.
	 */
	payerStatus(): { account: string; retired: boolean; }[] {
		return(this.#payerAccounts.map((payer) => {
			const account = payer.publicKeyString.get();
			return({ account, retired: this.#retiredPayers.has(account) });
		}));
	}

	protected async initRoutes(config: KeetaAnchorFeeSponsorServerConfig): Promise<KeetaAnchorHTTPServer.Routes> {
		const routes: KeetaAnchorHTTPServer.Routes = {
			...(await super.initRoutes(config))
		};

		/*
		 * A raw route, so that a malformed body is answered with a user
		 * error (400) instead of the 500 a parsed route gives it. The
		 * size limit still comes from the shared server.
		 */
		routes['POST /api/sponsor'] = {
			bodyType: 'raw',
			handler: async (_ignore_params, body, headers, url) => {
				const response = await this.#sponsor(body, headers['content-type'], url);

				return({
					output: JSON.stringify(response),
					contentType: 'application/json'
				});
			}
		};

		return(routes);
	}

	/**
	 * Log, best-effort: a logger that throws changes nothing about the
	 * request or the payers
	 */
	#log(level: 'error' | 'info', ...args: unknown[]): void {
		try {
			if (level === 'error') {
				this.logger.error(LOG_SOURCE, ...args);
			} else {
				this.logger.info(LOG_SOURCE, ...args);
			}
		} catch {
			/* Ignore logging failures */
		}
	}

	/**
	 * A node read before the votes. A failure is logged and answered as
	 * an internal error that says nothing was published. Nothing of the
	 * cause is passed on.
	 */
	async #readBeforeVotes<T>(what: string, context: string, read: () => Promise<T>): Promise<T> {
		try {
			return(await read());
		} catch (error) {
			this.#log('error', `${what} failed:`, error, context);
			throw(new Errors.Unavailable({ reason: 'internal-error' }));
		}
	}

	/**
	 * The budgets capped by what the payer holds, in the order of the
	 * configured budgets. A token the payer cannot pay from is left out.
	 * The fee block is built from this map, so it never asks the payer
	 * for more than it holds.
	 */
	async #affordableBudgets(payer: FeePayer, context: string): Promise<Map<TokenAddress, bigint>> {
		const affordable = new Map<TokenAddress, bigint>();
		for (const [token, budget] of this.#feeTokenBudgets) {
			const balance = await this.#readBeforeVotes('Reading the balance of the payer', context, async () => {
				return(await this.#client.getBalance(payer.account, token));
			});

			const amount = balance < budget ? balance : budget;
			if (amount > 0n) {
				affordable.set(token, amount);
			}
		}

		return(affordable);
	}

	/**
	 * Tell the provider about a publish. The hook is not awaited, and
	 * nothing it does reaches the request or the payers.
	 */
	#notifyPublished(record: KeetaFeeSponsorAnchorPublishRecord, context: string): void {
		const hook = this.#onPublished;
		if (hook === undefined) {
			return;
		}

		let result: unknown;
		try {
			result = hook(record);
		} catch (error) {
			this.#log('error', 'onPublished failed:', error, context);
			return;
		}

		Promise.resolve(result).catch((error: unknown) => {
			this.#log('error', 'onPublished rejected:', error, context);
		});
	}

	/**
	 * Refuse blocks that do not form a chain on top of the account head.
	 */
	async #assertBlocksExtendHead(account: KeetaNetAccount, snapshot: readonly string[], context: string): Promise<void> {
		const blocks = parseBlocks(snapshot);
		for (let index = 1; index < blocks.length; index++) {
			const block = blocks[index];
			const previous = blocks[index - 1];
			if (block === undefined || previous === undefined || !block.previous.compare(previous.hash)) {
				throw(new KeetaAnchorUserError(`The blocks do not form a chain: blocks[${index}] does not follow blocks[${index - 1}]`));
			}
		}

		const first = blocks[0];
		if (first === undefined) {
			throw(new KeetaAnchorUserError('No blocks to publish'));
		}

		const head = await this.#readBeforeVotes('Reading the account head', context, async () => {
			return(await this.#client.getHeadBlock(account));
		});
		if (!blockExtendsHead(head?.hash ?? null, first)) {
			throw(new KeetaAnchorUserError('The first block does not extend the account head'));
		}
	}

	async #sponsor(body: Buffer, contentType: string | undefined, url: URL): Promise<KeetaFeeSponsorAnchorSponsorResponseJSON> {
		/* After this moment (monotonic clock) the request is not published */
		const deadline = performance.now() + this.#maxPreVoteMs;

		/* 1. Content type and JSON */
		if (contentType !== 'application/json') {
			throw(new KeetaAnchorUserError('Unsupported content type: expected application/json'));
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(body.toString('utf-8'));
		} catch {
			throw(new KeetaAnchorUserError('The request body is not valid JSON'));
		}

		/* 2. The exact shape of the request */
		const request = assertUserInput(assertKeetaFeeSponsorAnchorSponsorRequestJSON, parsed);

		/* 3. Fields that would otherwise fail outside a user error */
		let account: KeetaNetAccount;
		try {
			account = KeetaNet.lib.Account.fromPublicKeyString(request.account).assertAccount();
		} catch {
			throw(fieldError('account', 'Not an account public key', request.account));
		}

		const timestamp = new Date(request.signed.timestamp);
		if (Number.isNaN(timestamp.valueOf()) || timestamp.toISOString() !== request.signed.timestamp) {
			throw(fieldError('signed.timestamp', 'Not an ISO 8601 timestamp', request.signed.timestamp));
		}

		/* 4. The blocks parse, carry valid signatures and are distinct */
		if (request.blocks.length < 1 || request.blocks.length > this.#maxBlocks) {
			throw(fieldError('blocks', `Between 1 and ${this.#maxBlocks} blocks are required`, request.blocks.length));
		}

		const snapshot: string[] = [];
		const blockHashes: string[] = [];
		for (const [index, entry] of request.blocks.entries()) {
			const path = `blocks[${index}]`;
			const bytes = decodeBase64Strict(entry);
			if (bytes === undefined) {
				throw(fieldError(path, 'Not base64'));
			}

			let block: KeetaNetBlock;
			try {
				block = new KeetaNet.lib.Block(bytes.toString('base64'));
			} catch {
				throw(fieldError(path, 'Not a validly signed block'));
			}

			const hash = block.hash.toString();
			if (blockHashes.includes(hash)) {
				throw(fieldError(path, 'The same block is listed more than once'));
			}

			blockHashes.push(hash);
			snapshot.push(Buffer.from(block.toBytes()).toString('base64'));
		}

		/* 5. Authentication, bound to this request and this server */
		const authContext = {
			...this.requestAuthContext('POST', url, parsed),
			acceptLegacySignatures: false
		};
		const signable = getFeeSponsorSponsorSignable({ account, blockHashes });

		/*
		 * The request signature travels inside the nonce, so a malformed
		 * one can throw while it is checked: answer that as a bad signature
		 */
		let signatureValid = false;
		try {
			signatureValid = await verifyRequestSignature(account, authContext, signable, request.signed);
		} catch {
			signatureValid = false;
		}
		if (!signatureValid) {
			throw(new KeetaAnchorUserError('Invalid signature'));
		}

		const authenticated = await verifyBodyAuth(authContext, request, function() {
			return(signable);
		}, this.resolvedCertificateChainRequirement);

		/* 6. A payer is never sponsored */
		const isPayer = this.#payerAccounts.some(function(payer) {
			return(payer.comparePublicKey(authenticated));
		});
		if (isPayer) {
			throw(new KeetaAnchorUserError('A fee payer account of this sponsor cannot be sponsored'));
		}

		/* 7. Only the caller's own blocks, signed by the caller alone */
		for (const [index, block] of parseBlocks(snapshot).entries()) {
			const path = `blocks[${index}]`;
			if (Array.isArray(block.signer) || !block.signer.comparePublicKey(authenticated)) {
				throw(fieldError(path, 'The block must be signed by the requesting account alone'));
			}

			if (!block.account.comparePublicKey(authenticated)) {
				throw(fieldError(path, 'The block must belong to the requesting account'));
			}

			if (block.purpose === KeetaNet.lib.Block.Purpose.FEE) {
				throw(fieldError(path, 'A fee block cannot be sponsored'));
			}

			if (block.network !== this.#network) {
				throw(fieldError(path, 'The block is for another network'));
			}
		}

		/* 8. One sponsored request per account at a time */
		const accountKey = authenticated.publicKeyString.get();
		if (this.#inProgress.has(accountKey)) {
			throw(new KeetaAnchorUserError('A request for this account is in progress'));
		}

		this.#inProgress.add(accountKey);
		try {
			return(await this.#sponsorReserved({
				account: authenticated,
				snapshot,
				blockHashes,
				deadline,
				context: `account ${accountKey} block ${blockHashes[0] ?? 'none'}`
			}));
		} finally {
			this.#inProgress.delete(accountKey);
		}
	}

	async #sponsorReserved(request: {
		account: KeetaNetAccount;
		snapshot: readonly string[];
		blockHashes: readonly string[];
		/* performance.now() value after which the publish is not started */
		deadline: number;
		/* "account <key> block <hash>", for the log lines of this request */
		context: string;
	}): Promise<KeetaFeeSponsorAnchorSponsorResponseJSON> {
		const { account, snapshot, deadline, context } = request;

		/* 9. The blocks form a chain on top of the account head */
		await this.#assertBlocksExtendHead(account, snapshot, context);

		/*
		 * 10. Policy. A failure is not passed on, whatever was thrown: the
		 * caller is told only that nothing was published.
		 */
		let allowed: unknown;
		try {
			allowed = await this.#isSponsored({ account, blocks: parseBlocks(snapshot) });
		} catch (error) {
			this.#log('error', 'isSponsored failed:', error, context);
			throw(new Errors.Unavailable({ reason: 'internal-error' }));
		}

		if (allowed === false) {
			throw(new Errors.Refused({ reason: 'not-sponsored' }));
		}

		if (allowed !== true) {
			this.#log('error', 'isSponsored returned a value that is not a boolean:', allowed, context);
			throw(new Errors.Unavailable({ reason: 'internal-error' }));
		}

		/*
		 * 11. Price the request with quotes, which ask no vote and so
		 * leave no lock on the account when the request is refused
		 */
		let quotes: Awaited<ReturnType<KeetaNet.Client['getVoteQuotes']>>;
		try {
			quotes = await this.#client.getVoteQuotes(parseBlocks(snapshot));
		} catch (error) {
			/*
			 * Only the caller's blocks have been shown to the network at
			 * this point, so a ledger refusal (for example a send above
			 * the balance) is the caller's mistake. Name the code only,
			 * not the library's message.
			 */
			if (KeetaNet.lib.Error.isInstance(error) && error.code.startsWith('LEDGER_')) {
				this.#log('info', 'The network refused the blocks of a request at the quote step:', error, context);
				throw(new KeetaAnchorUserError(`The network refused the blocks: ${error.code}`));
			}

			this.#log('error', 'Getting fee quotes failed:', error, context);
			throw(new Errors.Unavailable({ reason: 'internal-error' }));
		}

		if (!quotedFeesFitBudgets(quotes, this.#feeTokenBudgets, this.#baseToken)) {
			throw(new Errors.Refused({ reason: 'fee-over-budget' }));
		}

		/*
		 * 12. Publish, with a fee block from one of the payers. Each payer
		 * is tried at most once, one at a time. A payer that cannot pay the
		 * quoted fees from its balance is skipped (and stays in the pool:
		 * it can be funded again). Once `transmit` was called no other
		 * payer is tried.
		 */
		const tried = new Set<FeePayer>();
		let shortOfFunds = 0;
		let result: { published: Awaited<ReturnType<KeetaNet.Client['transmit']>>; feeAccount: GenericAccount | null; fees: Map<string, bigint>; } | null = null;
		while (result === null) {
			try {
				result = await this.#pool.run(async (payer, retire) => {
					tried.add(payer);
					const published = await this.#publishWithPayer({ ...request, quotes }, payer, retire);
					if (published === null) {
						shortOfFunds++;
					}

					return(published);
				}, {
					exclude: tried,
					maxWaiting: this.#maxQueueLength,
					deadline
				});
			} catch (error) {
				if (!(error instanceof PayerPoolError)) {
					throw(error);
				}

				if (error.code === 'exhausted') {
					if (shortOfFunds > 0) {
						this.#log('error', `No payer can pay the quoted fees from its balance (${shortOfFunds} short of funds, ${this.#retiredPayers.size} taken out of the pool); fund the payers:`, context);
					} else {
						this.#log('error', 'No payer is left in the pool; recover the payers and restart the process:', context);
					}
					throw(new Errors.Unavailable({ reason: 'no-payer' }));
				}

				this.#log('info', error.code === 'queue-full' ? 'Too many requests are waiting for a payer:' : 'No payer was free before the deadline of the request:', context);
				throw(new Errors.Unavailable({ reason: 'busy' }));
			}
		}

		const feeAccount = result.feeAccount === null ? null : result.feeAccount.publicKeyString.get();
		const blocksHash = result.published.voteStaple.blocksHash.toString();
		this.#log('info', 'Published a sponsored staple:', context, 'fee account', feeAccount ?? 'none', 'fees', feeAmountsText(result.fees), 'blocksHash', blocksHash);

		/* Outside the payer reservation. Every call gets new objects. */
		this.#notifyPublished({
			account: account.publicKeyString.get(),
			blockHashes: [...request.blockHashes],
			blocksHash,
			feeAccount,
			fees: [...result.fees].map(function([token, amount]) {
				return({ token, amount });
			})
		}, context);

		return({
			ok: true,
			published: true,
			blocksHash,
			feeAccount
		});
	}

	/**
	 * Publish with one payer, which the caller holds. Returns `null`,
	 * before any vote, when the payer cannot pay the quoted fees from its
	 * balance.
	 */
	async #publishWithPayer(request: {
		account: KeetaNetAccount;
		snapshot: readonly string[];
		deadline: number;
		context: string;
		quotes: Awaited<ReturnType<KeetaNet.Client['getVoteQuotes']>>;
	}, payer: FeePayer, retire: () => void): Promise<{ published: Awaited<ReturnType<KeetaNet.Client['transmit']>>; feeAccount: GenericAccount | null; fees: Map<string, bigint>; } | null> {
		const { account, snapshot, deadline, quotes } = request;
		const payerKey = payer.account.publicKeyString.get();
		const context = `${request.context} payer ${payerKey}`;

		/* The request may have waited for a payer: check the head again */
		await this.#assertBlocksExtendHead(account, snapshot, context);

		/*
		 * The payer must be able to pay the quoted fees from its own
		 * balance. This is checked before any vote, so a payer without
		 * funds locks no user's account.
		 */
		const affordable = await this.#affordableBudgets(payer, context);
		if (!quotedFeesFitBudgets(quotes, affordable, this.#baseToken)) {
			this.#log('error', 'The payer cannot pay the quoted fees from its balance; fund it. Trying the next payer:', context);
			return(null);
		}

		const blocks = parseBlocks(snapshot);
		const fee: { account: GenericAccount | null; amounts: Map<string, bigint>; } = { account: null, amounts: new Map() };
		let feeCallbackEntered = false;

		/*
		 * After the deadline the server does not call `transmit`. Nothing
		 * stands between this check and the call. Inside that call the
		 * library may still wait before the vote request leaves.
		 */
		if (performance.now() >= deadline) {
			this.#log('info', 'The request did not reach the publish step within maxPreVoteMs:', context);
			throw(new Errors.Unavailable({ reason: 'busy' }));
		}

		try {
			const published = await this.#client.transmit(blocks, {
				quotes,
				generateFeeBlock: async (staple) => {
					feeCallbackEntered = true;

					/*
					 * An empty map would mean "no cap" to the builder. It
					 * only arises when the quotes asked no fee and the
					 * payer holds nothing within the budgets.
					 */
					if (affordable.size === 0) {
						throw(new Error('The votes ask a fee that the quotes did not ask'));
					}

					/*
					 * The budgets, capped by the payer's balances, stay a
					 * hard cap: if the votes ask more than the quotes did,
					 * the payer still does not pay more
					 */
					const feeBlock = await payer.userClient.initBuilder().computeFeeBlock(staple, {
						feeTokenBudgets: new Map(affordable)
					});
					fee.account = feeBlock.account;
					fee.amounts = feeBlockAmounts(feeBlock);

					return(feeBlock);
				}
			});

			/* Only a literal `true` counts as published */
			// eslint-disable-next-line @typescript-eslint/no-unnecessary-boolean-literal-compare
			if (published.publish !== true) {
				throw(new Error('The staple was not published'));
			}

			return({ published, feeAccount: fee.account, fees: fee.amounts });
		} catch (error) {
			/*
			 * Before the fee callback, the request holds only blocks of the
			 * caller's own account, so this code can only mean that a
			 * representative already holds a vote for that account. The
			 * payer made no fee block.
			 */
			if (!feeCallbackEntered && KeetaNet.lib.Error.isInstance(error) && error.code === 'LEDGER_SUCCESSOR_VOTE_EXISTS') {
				this.#log('info', 'The network refused to vote on the blocks, the account may be locked:', error, context);
				throw(new KeetaAnchorUserError(LOCKED_ACCOUNT_MESSAGE));
			}

			/*
			 * A payer whose own head holds a vote cannot pay again
			 * until it is recovered. This is decided before anything
			 * is logged, so a failing logger cannot give such a payer
			 * back to the pool.
			 */
			let retired = false;
			let pendingError: unknown;
			if (fee.account !== null) {
				let blocked = true;
				try {
					const pending = await this.#client.getPendingBlock(fee.account);
					/*
					 * getPendingBlock also reads null when no
					 * representative answers. Reading the head
					 * fails then, so an unreachable network counts
					 * as an unknown state.
					 */
					await this.#client.getHeadBlock(fee.account);
					blocked = pending !== null;
				} catch (checkError) {
					pendingError = checkError ?? new Error('unknown error');
				}

				if (blocked) {
					retire();
					this.#retiredPayers.add(payerKey);
					retired = true;
				}
			}

			this.#log('error', 'Publishing the sponsored staple failed:', error, context);
			if (retired) {
				if (pendingError !== undefined) {
					this.#log('error', 'The state of the payer cannot be read, so it is taken out of the pool; check it for a pending block and recover it with recoverAccount before using it again:', pendingError, context);
				} else {
					this.#log('error', 'The payer holds a pending block and is taken out of the pool; recover it with recoverAccount before using it again:', context);
				}

				if (this.#retiredPayers.size === this.#payerAccounts.length) {
					this.#log('error', 'Every payer is taken out of the pool: requests that reach the payer step are answered 503 no-payer until the payers are recovered and the process is restarted:', context);
				}
			}

			throw(new Error('Publishing the sponsored staple failed'));
		}
	}

	protected async buildServiceMetadata(): Promise<FeeSponsorServiceMetadata> {
		const acceptedIssuerDNs = this.acceptedIssuerDNs();
		const authentication: ServiceMetadataAuthenticationType = {
			method: 'keeta-account',
			type: 'required'
		};

		return({
			operations: {
				sponsor: {
					url: (new URL('/api/sponsor', this.url)).toString(),
					options: { authentication }
				}
			},
			...(acceptedIssuerDNs !== undefined && { acceptedIssuerDNs })
		});
	}
}
