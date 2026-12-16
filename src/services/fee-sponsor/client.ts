import { lib as KeetaNetLib } from '@keetanetwork/keetanet-client';
import type { UserClient as KeetaNetUserClient } from '@keetanetwork/keetanet-client';
import type { GenericAccount } from '@keetanetwork/keetanet-client/lib/account.js';
import { createAssertEquals } from 'typia';
import { getDefaultResolver } from '../../config.js';
import type { Logger } from '../../lib/log/index.ts';
import Resolver from '../../lib/resolver.js';
import type { ServiceMetadataEndpoint, SharedLookupCriteria } from '../../lib/resolver.ts';
import { KeetaAnchorError } from '../../lib/error.js';
import { signRequest } from '../../lib/http-server/request-signing.js';
import type { SignableAccount } from '../../lib/utils/signing.js';
import { Buffer } from '../../lib/utils/buffer.js';
import type { KeetaNetAccount, KeetaNetBlock } from './common.js';
import {
	Errors,
	getFeeSponsorSponsorSignable,
	isKeetaFeeSponsorAnchorRefusedReason,
	isKeetaFeeSponsorAnchorSponsorResponseJSON,
	isKeetaFeeSponsorAnchorUnavailableReason,
	requiredQuotedFees
} from './common.js';

export type KeetaFeeSponsorAnchorClientConfig = {
	id?: string;
	/**
	 * Debug lines of this client. A throw in the logger is ignored. The
	 * default resolver is given the same protected logger. A `resolver`
	 * passed in here keeps the logger it was built with.
	 */
	logger?: Logger | undefined;
	resolver?: Resolver;
} & Omit<NonNullable<Parameters<typeof getDefaultResolver>[1]>, 'client'>;

export interface KeetaFeeSponsorAnchorSponsorOptions {
	/**
	 * Use this provider. By default the first provider found is used.
	 */
	providerID?: string;

	/**
	 * How long to wait for the sponsor, in milliseconds: a finite number
	 * above 0. Default 30 000.
	 */
	timeoutMs?: number;

	/**
	 * Publish the same blocks self-paid when, and only when, the sponsor
	 * answers that it did not publish them and never started to: a
	 * refusal (`Errors.Refused`, 403) or a sponsor that cannot handle the
	 * request (`Errors.Unavailable`, 503). Never after a timeout or any
	 * other answer, because the sponsor may still be publishing. The
	 * self-paid publish uses the `UserClient` given to the constructor,
	 * behind the check of `selfPayCheck`.
	 */
	fallbackToSelfPay?: boolean;

	/**
	 * Before a self-paid fallback, check that the account can pay the quoted
	 * fee on top of what its blocks send. The check knows the default fee
	 * options of the UserClient only (fee block on the signer, base token
	 * first) and the common operation types. When it cannot be made, or
	 * shows a shortfall, the blocks are not published self-paid and the
	 * sponsor's answer is thrown. Set it to false to publish without the
	 * check, for example when the UserClient sets `feeToken` or
	 * `prioritizeUserFeeTokens`, or pays its fees through its own
	 * `generateFeeBlock` (which this client cannot see). Default true.
	 */
	selfPayCheck?: boolean;
}

export interface KeetaFeeSponsorAnchorSponsorResult {
	/**
	 * Stable identifier of the published staple
	 */
	blocksHash: string;

	/**
	 * The caller's blocks as they were submitted, without a fee block
	 */
	blocks: KeetaNetBlock[];

	/**
	 * The account of the staple's fee block, or `null` without one
	 */
	feeAccount: GenericAccount | null;

	/**
	 * `sponsor` when the fee block is on another account, `self` when it
	 * is on the caller's account, `none` when the staple has no fee block.
	 *
	 * It is derived from the fee block's account only. So after a
	 * self-paid fallback it reads `sponsor` when the caller's own
	 * `UserClient` is configured to pay its fees from another account.
	 */
	paidBy: 'sponsor' | 'self' | 'none';
}

type UserClientBuilder = ReturnType<KeetaNetUserClient['initBuilder']>;
type VoteStaple = Awaited<ReturnType<KeetaNetUserClient['transmit']>>['voteStaple'];
type VoteQuotes = Awaited<ReturnType<KeetaNetUserClient['client']['getVoteQuotes']>>;
type NotPublishedAnswer = InstanceType<typeof Errors.Refused> | InstanceType<typeof Errors.Unavailable>;

const DEFAULT_TIMEOUT_MS = 30_000;

const CHECK_AND_RECOVER_GUIDANCE = 'Check with getVoteStaple(blockHash) for one of the blocks. If they are not published, userClient.recover(true) publishes the pending blocks self-paid, which needs funds for the fee; ' +
	'a lock left by temporary votes also ends by itself after 5 minutes, a lock left by permanent votes does not.';

/**
 * A logger whose methods never throw: a throw of the caller's logger is
 * ignored
 */
function protectLogger(logger: Logger): Logger {
	function wrap(method: 'log' | 'debug' | 'info' | 'warn' | 'error') {
		return(function(...args: unknown[]): void {
			try {
				Reflect.apply(logger[method], logger, args);
			} catch {
				/* Ignore logging failures */
			}
		});
	}

	return({
		log: wrap('log'),
		debug: wrap('debug'),
		info: wrap('info'),
		warn: wrap('warn'),
		error: wrap('error')
	});
}

/* Operation types the self-pay check knows. SEND is the one that spends. */
const SPENDING_OPERATION = KeetaNetLib.Block.OperationType.SEND;
const NON_SPENDING_OPERATIONS: readonly unknown[] = [
	KeetaNetLib.Block.OperationType.SET_REP,
	KeetaNetLib.Block.OperationType.SET_INFO,
	KeetaNetLib.Block.OperationType.MODIFY_PERMISSIONS,
	KeetaNetLib.Block.OperationType.CREATE_IDENTIFIER,
	KeetaNetLib.Block.OperationType.MANAGE_CERTIFICATE
];

const OUTCOME_UNKNOWN_MESSAGE = `The outcome of the sponsored publish is unknown: the blocks may still be published. ${CHECK_AND_RECOVER_GUIDANCE}`;

/**
 * The error for an answer that is neither a success nor a refusal. A
 * server error may have come after the votes, so its message says that
 * the blocks may be published or the account locked. It never leads to a
 * fallback.
 */
function unexpectedAnswerError(status: number, detail: string | undefined, cause: unknown): Error {
	let message = `Unexpected answer from the fee sponsor (HTTP ${status})`;
	if (detail !== undefined) {
		message += `: ${detail}`;
	}

	if (status >= 500) {
		message += `. The blocks may have been published, or the account may be locked. ${CHECK_AND_RECOVER_GUIDANCE}`;
	}

	return(new Error(message, { cause }));
}

/**
 * The sponsor's answer did not arrive in time and one look at the ledger
 * did not show the blocks as published (the sponsor may still publish
 * them). Or a self-paid publish after a typed "not published" answer
 * could not be shown to have happened. No self-paid publish follows a
 * timeout: a caller that wants one checks the ledger and calls
 * `userClient.transmit` itself.
 */
export class KeetaFeeSponsorAnchorOutcomeUnknownError extends Error {
	constructor(message?: string, options?: { cause?: unknown; }) {
		super(message ?? OUTCOME_UNKNOWN_MESSAGE, options);
		this.name = 'KeetaFeeSponsorAnchorOutcomeUnknownError';
	}
}

const assertServiceMetadataEndpoint = createAssertEquals<ServiceMetadataEndpoint>();

function parseBlocks(snapshot: readonly string[]): KeetaNetBlock[] {
	return(snapshot.map(function(entry) {
		return(new KeetaNetLib.Block(entry));
	}));
}

function blockHashes(snapshot: readonly string[]): string[] {
	return(parseBlocks(snapshot).map(function(block) {
		return(block.hash.toString());
	}));
}

class KeetaFeeSponsorAnchorClient {
	readonly resolver: Resolver;
	readonly id: string;
	readonly #userClient: KeetaNetUserClient;
	readonly #signer: SignableAccount;
	readonly #logger: Logger | undefined;

	/**
	 * The account of `userClient` signs the request and the blocks, and
	 * is the account that pays in a self-paid fallback, so it must be the
	 * client's signer.
	 */
	constructor(userClient: KeetaNetUserClient, config: KeetaFeeSponsorAnchorClientConfig = {}) {
		const signer = userClient.signer;
		if (signer === null) {
			throw(new Error('The UserClient has no signer: a sponsored request is signed by the account of its blocks'));
		}

		let account: GenericAccount;
		try {
			account = userClient.account;
		} catch (error) {
			throw(new Error('The UserClient has no account', { cause: error }));
		}

		if (!account.comparePublicKey(signer)) {
			throw(new Error('The UserClient account differs from its signer: a sponsored request is signed by the account of its blocks'));
		}

		/* A logger that throws must not change an outcome, here or in the resolver */
		const logger = config.logger === undefined ? undefined : protectLogger(config.logger);

		this.#userClient = userClient;
		this.#signer = signer.assertAccount();
		this.#logger = logger;
		this.resolver = config.resolver ?? getDefaultResolver(userClient, { ...config, logger });
		this.id = config.id ?? crypto.randomUUID();
	}

	get #account(): KeetaNetAccount {
		return(this.#signer);
	}

	async #getSponsorURL(providerID: string | undefined): Promise<URL> {
		let shared: SharedLookupCriteria | undefined;
		if (providerID !== undefined) {
			shared = { providerIDs: [providerID] };
		}

		const services = await this.resolver.lookup('feeSponsor', {}, shared);
		const service = Object.values(services ?? {})[0];
		if (service === undefined) {
			throw(new Error(providerID === undefined ? 'No fee sponsor found' : `Fee sponsor ${providerID} not found`));
		}

		const operations = await service.operations('object');
		if (operations.sponsor === undefined) {
			throw(new Error('The fee sponsor has no sponsor operation'));
		}

		const endpoint = assertServiceMetadataEndpoint(await Resolver.Metadata.fullyResolveValuizable(operations.sponsor));
		if (typeof endpoint === 'string' || endpoint.options?.authentication?.method !== 'keeta-account' || endpoint.options.authentication.type !== 'required') {
			throw(new Error('The sponsor operation must require keeta-account authentication'));
		}

		return(new URL(endpoint.url));
	}

	/**
	 * Refuse, before anything is sent, blocks that a sponsor would refuse
	 */
	#assertOwnBlocks(blocks: KeetaNetBlock[]): void {
		if (blocks.length === 0) {
			throw(new Error('At least one block is required'));
		}

		for (const [index, block] of blocks.entries()) {
			if (!block.account.comparePublicKey(this.#account)) {
				throw(new Error(`blocks[${index}] does not belong to the account of this client`));
			}

			if (Array.isArray(block.signer) || !block.signer.comparePublicKey(this.#account)) {
				throw(new Error(`blocks[${index}] is not signed by the account of this client alone`));
			}

			if (block.purpose === KeetaNetLib.Block.Purpose.FEE) {
				throw(new Error(`blocks[${index}] is a fee block`));
			}

			if (block.network !== this.#userClient.network) {
				throw(new Error(`blocks[${index}] is for another network`));
			}
		}
	}

	/**
	 * Who paid, from the account of the fee block: nobody without one, the
	 * caller when it is the caller's account, else the sponsor
	 */
	#paidBy(feeAccount: GenericAccount | null): KeetaFeeSponsorAnchorSponsorResult['paidBy'] {
		if (feeAccount === null) {
			return('none');
		}

		if (feeAccount.comparePublicKey(this.#account)) {
			return('self');
		}

		return('sponsor');
	}

	#resultFromStaple(staple: VoteStaple, snapshot: readonly string[]): KeetaFeeSponsorAnchorSponsorResult {
		const feeBlock = staple.blocks.find(function(block) {
			return(block.purpose === KeetaNetLib.Block.Purpose.FEE);
		});

		const feeAccount = feeBlock?.account ?? null;

		return({
			blocksHash: staple.blocksHash.toString(),
			blocks: parseBlocks(snapshot),
			feeAccount,
			paidBy: this.#paidBy(feeAccount)
		});
	}

	/**
	 * The staple that holds exactly the submitted blocks, in order, if it
	 * is on the ledger
	 */
	async #findSettledStaple(snapshot: readonly string[]): Promise<VoteStaple | null> {
		const hashes = blockHashes(snapshot);

		let found: VoteStaple | null = null;
		for (const hash of hashes) {
			let staple: VoteStaple | null;
			try {
				staple = await this.#userClient.client.getVoteStaple(hash);
			} catch (error) {
				this.#logger?.debug('FeeSponsorAnchor', 'Looking up the staple of', hash, 'failed:', error);
				return(null);
			}

			if (staple === null) {
				return(null);
			}

			if (found !== null && found.blocksHash.toString() !== staple.blocksHash.toString()) {
				return(null);
			}

			found = staple;
		}

		if (found === null) {
			return(null);
		}

		const stapleHashes = found.blocks.filter(function(block) {
			return(block.purpose !== KeetaNetLib.Block.Purpose.FEE);
		}).map(function(block) {
			return(block.hash.toString());
		});

		if (stapleHashes.length !== hashes.length || stapleHashes.some(function(hash, index) {
			return(hash !== hashes[index]);
		})) {
			return(null);
		}

		return(found);
	}

	/**
	 * One look at the ledger: the result for the submitted blocks when they
	 * are there, else `null` (which proves nothing)
	 */
	async #settledResult(snapshot: readonly string[]): Promise<KeetaFeeSponsorAnchorSponsorResult | null> {
		const settled = await this.#findSettledStaple(snapshot);
		if (settled === null) {
			return(null);
		}

		return(this.#resultFromStaple(settled, snapshot));
	}

	/**
	 * Publish the submitted blocks, paid by the caller, with the given
	 * quotes when there are any. If that publish fails, the blocks may
	 * already be on the ledger (published by an earlier attempt): that is
	 * checked before giving up.
	 */
	async #publishSelfPaid(snapshot: readonly string[], quotes?: VoteQuotes): Promise<KeetaFeeSponsorAnchorSponsorResult> {
		let transmitError: unknown;
		try {
			const blocks = parseBlocks(snapshot);
			const result = quotes === undefined ? await this.#userClient.transmit(blocks) : await this.#userClient.transmit(blocks, { quotes });
			/* Only a literal `true` counts as published */
			// eslint-disable-next-line @typescript-eslint/no-unnecessary-boolean-literal-compare
			if (result.publish === true) {
				return(this.#resultFromStaple(result.voteStaple, snapshot));
			}

			transmitError = new Error('The self-paid publish was not accepted');
		} catch (error) {
			transmitError = error;
		}

		const settled = await this.#findSettledStaple(snapshot);
		if (settled !== null) {
			return(this.#resultFromStaple(settled, snapshot));
		}

		throw(new KeetaFeeSponsorAnchorOutcomeUnknownError(undefined, { cause: transmitError }));
	}

	/**
	 * Before a self-paid fallback: publish only when the account can pay
	 * the quoted fee on top of what its blocks send, as far as this client
	 * can tell. Otherwise the sponsor's answer is thrown: the client asked
	 * no vote then, and an account that was already held by a vote from
	 * elsewhere stays as it was.
	 */
	async #publishSelfPaidChecked(answer: NotPublishedAnswer, snapshot: readonly string[]): Promise<KeetaFeeSponsorAnchorSponsorResult> {
		const giveUp = (reason: string): never => {
			this.#logger?.debug('FeeSponsorAnchor', 'No self-paid publish:', reason);
			throw(answer);
		};

		/* 1. Fee options the check does not know */
		const config = this.#userClient.config;
		if (config.feeToken !== undefined || config.prioritizeUserFeeTokens === true) {
			giveUp('the UserClient sets fee options the check does not know (set selfPayCheck: false to publish anyway)');
		}

		/* 2. Operation types. Only SEND spends. */
		const blocks = parseBlocks(snapshot);
		const spending = new Map<string, bigint>();
		for (const block of blocks) {
			for (const operation of block.operations) {
				if (operation.type === SPENDING_OPERATION) {
					const token = operation.token.publicKeyString.get();
					spending.set(token, (spending.get(token) ?? 0n) + operation.amount);
				} else if (!NON_SPENDING_OPERATIONS.includes(operation.type)) {
					giveUp(`the blocks hold an operation the check does not know (type ${String(operation.type)})`);
				}
			}
		}

		/* 3. Quotes, which ask no vote */
		let quotes: VoteQuotes;
		try {
			quotes = await this.#userClient.client.getVoteQuotes(parseBlocks(snapshot));
		} catch (error) {
			this.#logger?.debug('FeeSponsorAnchor', 'Getting fee quotes for the self-paid publish failed:', error);
			const settled = await this.#settledResult(snapshot);
			if (settled !== null) {
				return(settled);
			}

			return(giveUp('the fee quotes could not be read'));
		}

		if (quotes.length === 0) {
			giveUp('no representative named a fee');
		}

		/* 4. The fee per token: the base token alternative, else the first */
		const baseToken = this.#userClient.baseToken;
		const fees = new Map<string, { token: typeof baseToken; amount: bigint; }>();
		for (const quote of quotes) {
			const alternatives = requiredQuotedFees(quote);
			if (alternatives === undefined) {
				continue;
			}

			const chosen = alternatives.find(function(alternative) {
				return(alternative.token === undefined || alternative.token.comparePublicKey(baseToken));
			}) ?? alternatives[0];
			if (chosen === undefined) {
				continue;
			}

			const token = chosen.token ?? baseToken;
			const key = token.publicKeyString.get();
			fees.set(key, { token, amount: (fees.get(key)?.amount ?? 0n) + chosen.amount });
		}

		/* 5 and 6. Funds for the fee on top of what the blocks send */
		for (const [key, fee] of fees) {
			let balance: bigint;
			try {
				balance = await this.#userClient.client.getBalance(this.#account, fee.token);
			} catch (error) {
				this.#logger?.debug('FeeSponsorAnchor', 'Reading the balance for the self-paid publish failed:', error);
				const settled = await this.#settledResult(snapshot);
				if (settled !== null) {
					return(settled);
				}

				return(giveUp('the balance could not be read'));
			}

			if (balance < fee.amount + (spending.get(key) ?? 0n)) {
				giveUp(`the account cannot pay the fee of ${fee.amount} in ${key} on top of what its blocks send`);
			}
		}

		/* 7. Publish, with the quotes that were checked */
		return(await this.#publishSelfPaid(snapshot, quotes));
	}

	/**
	 * The typed "not published" answer in a response, or `null` when it is
	 * not exactly one: a refusal (`Errors.Refused`) with status 403, or
	 * `Errors.Unavailable` with status 503. Such an answer may lead to a
	 * self-paid publish, so it is read from the body's own properties,
	 * without the shared error class lookup.
	 */
	async #notPublishedAnswerOf(status: number, responseJSON: unknown): Promise<NotPublishedAnswer | null> {
		if (typeof responseJSON !== 'object' || responseJSON === null || Array.isArray(responseJSON)) {
			return(null);
		}

		const body = responseJSON;
		function own(key: string): unknown {
			if (!Object.prototype.hasOwnProperty.call(body, key)) {
				return(undefined);
			}

			return(Object.getOwnPropertyDescriptor(body, key)?.value);
		}

		if (own('ok') !== false || own('published') !== false) {
			return(null);
		}

		const name = own('name');
		const reason = own('reason');
		try {
			if (status === 403 && name === Errors.Refused.name && isKeetaFeeSponsorAnchorRefusedReason(reason)) {
				return(await Errors.Refused.fromJSON(body));
			}

			if (status === 503 && name === Errors.Unavailable.name && isKeetaFeeSponsorAnchorUnavailableReason(reason)) {
				return(await Errors.Unavailable.fromJSON(body));
			}
		} catch (error) {
			this.#logger?.debug('FeeSponsorAnchor', 'A "not published" answer did not parse:', error);
			return(null);
		}

		return(null);
	}

	async #unexpectedAnswer(status: number, responseJSON: unknown): Promise<Error> {
		let parsed: KeetaAnchorError | undefined;
		try {
			parsed = await KeetaAnchorError.fromJSON(responseJSON);
		} catch {
			parsed = undefined;
		}

		/*
		 * Pass on a real error of this library, but never a typed "not
		 * published" answer: one that does not come with its status is
		 * not trusted as one. A server error always gets the message that
		 * says the blocks may be published or the account locked.
		 */
		if (status < 500 && parsed instanceof KeetaAnchorError && !Errors.Refused.isInstance(parsed) && !Errors.Unavailable.isInstance(parsed)) {
			return(parsed);
		}

		return(unexpectedAnswerError(status, undefined, parsed ?? responseJSON));
	}

	/**
	 * The sponsor gave no answer in time: look at the ledger once, and
	 * otherwise report an unknown outcome. No self-paid publish follows,
	 * because the sponsor may still be publishing.
	 */
	async #noAnswer(snapshot: readonly string[], cause: unknown): Promise<KeetaFeeSponsorAnchorSponsorResult> {
		const settled = await this.#settledResult(snapshot);
		if (settled !== null) {
			return(settled);
		}

		throw(new KeetaFeeSponsorAnchorOutcomeUnknownError(undefined, { cause }));
	}

	/**
	 * Have a sponsor publish the caller's blocks and pay their fee.
	 *
	 * The blocks are encoded once. Every later step (signing, the
	 * fallback, the result) works from that encoding.
	 *
	 * A refusal rejects with `Errors.Refused` (403), and a sponsor that
	 * cannot handle the request with `Errors.Unavailable` (503). Both say
	 * that nothing was published, and with `fallbackToSelfPay` both lead
	 * to a self-paid publish of the same blocks, behind the check of
	 * `selfPayCheck`. When no answer arrives in time, or the transport
	 * fails, or the sponsor answers with another server error, or the body
	 * of a 200 or of a server error does not arrive, the client looks at
	 * the ledger once and returns the published staple if it is there.
	 * Otherwise a timeout or a 200 without its body rejects with
	 * {@link KeetaFeeSponsorAnchorOutcomeUnknownError} and the rest with
	 * their own error. None of these leads to a self-paid publish. This
	 * client never calls `recover` by itself.
	 *
	 * The options are read once, when the call starts.
	 */
	async sponsor(input: UserClientBuilder | KeetaNetBlock[], options: KeetaFeeSponsorAnchorSponsorOptions = {}): Promise<KeetaFeeSponsorAnchorSponsorResult> {
		/* Read once, before anything is awaited: a later change of the object changes nothing */
		const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		const providerID = options.providerID;
		const fallbackToSelfPay = options.fallbackToSelfPay;
		const selfPayCheck = options.selfPayCheck;
		if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
			throw(new Error('timeoutMs must be a finite number above 0'));
		}

		let blocks: KeetaNetBlock[];
		if (Array.isArray(input)) {
			blocks = input;
		} else {
			blocks = (await input.computeBlocks()).blocks;
		}

		const snapshot = blocks.map(function(block) {
			return(Buffer.from(block.toBytes()).toString('base64'));
		});

		this.#assertOwnBlocks(parseBlocks(snapshot));

		const url = await this.#getSponsorURL(providerID);
		const body = {
			account: this.#account.publicKeyString.get(),
			blocks: snapshot
		};
		const signed = await signRequest(this.#signer, { method: 'POST', url, body }, getFeeSponsorSponsorSignable({
			account: this.#account,
			blockHashes: blockHashes(snapshot)
		}));

		const signal = AbortSignal.timeout(timeoutMs);

		let response: Response;
		try {
			response = await fetch(url, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'Accept': 'application/json'
				},
				body: JSON.stringify({ ...body, signed }),
				redirect: 'error',
				signal
			});
		} catch (error) {
			/* Only the client's own timeout counts as "no answer" */
			if (!signal.aborted) {
				/* The request may have arrived: look at the ledger once */
				const settled = await this.#settledResult(snapshot);
				if (settled !== null) {
					return(settled);
				}

				throw(error);
			}

			return(await this.#noAnswer(snapshot, error));
		}

		const status = response.status;
		let responseText: string;
		try {
			responseText = await response.text();
		} catch (bodyError) {
			/*
			 * The status arrived but the body did not, because of the
			 * client's timeout or because the connection broke. A 200 may
			 * still mean the blocks were published, and a server error may
			 * have come after a publish: both look at the ledger. No
			 * status here leads to a fallback.
			 */
			if (status === 200) {
				return(await this.#noAnswer(snapshot, bodyError));
			}

			if (status >= 500) {
				const settled = await this.#settledResult(snapshot);
				if (settled !== null) {
					return(settled);
				}
			}

			throw(unexpectedAnswerError(status, signal.aborted ? 'its body did not arrive in time' : 'its body did not arrive', bodyError));
		}

		/* A body that arrived complete but is not JSON is an unexpected answer, without a lookup */
		let responseJSON: unknown;
		try {
			responseJSON = JSON.parse(responseText);
		} catch {
			responseJSON = undefined;
		}

		/* The validator only accepts `ok: true` and `published: true` */
		if (status === 200 && isKeetaFeeSponsorAnchorSponsorResponseJSON(responseJSON)) {
			let feeAccount: GenericAccount | null = null;
			if (responseJSON.feeAccount !== null) {
				try {
					feeAccount = KeetaNetLib.Account.fromPublicKeyString(responseJSON.feeAccount);
				} catch (error) {
					throw(unexpectedAnswerError(status, 'feeAccount is not an account', error));
				}
			}

			return({
				blocksHash: responseJSON.blocksHash,
				blocks: parseBlocks(snapshot),
				feeAccount,
				paidBy: this.#paidBy(feeAccount)
			});
		}

		/* A typed "not published" answer: the only one that may lead to a fallback */
		const notPublished = await this.#notPublishedAnswerOf(status, responseJSON);
		if (notPublished !== null) {
			if (fallbackToSelfPay !== true) {
				throw(notPublished);
			}

			if (selfPayCheck === false) {
				this.#logger?.debug('FeeSponsorAnchor', 'The sponsor did not publish, publishing self-paid without the check:', notPublished.reason);
				return(await this.#publishSelfPaid(snapshot));
			}

			this.#logger?.debug('FeeSponsorAnchor', 'The sponsor did not publish, checking for a self-paid publish:', notPublished.reason);
			return(await this.#publishSelfPaidChecked(notPublished, snapshot));
		}

		/* A server error may have come after a publish: look at the ledger once */
		if (status >= 500) {
			const settled = await this.#settledResult(snapshot);
			if (settled !== null) {
				return(settled);
			}
		}

		throw(await this.#unexpectedAnswer(status, responseJSON));
	}
}

export default KeetaFeeSponsorAnchorClient;
