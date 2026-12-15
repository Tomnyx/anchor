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
import { Errors, getFeeSponsorSponsorSignable, isKeetaFeeSponsorAnchorRefusedReason, isKeetaFeeSponsorAnchorSponsorResponseJSON } from './common.js';

export type KeetaFeeSponsorAnchorClientConfig = {
	id?: string;
	logger?: Logger | undefined;
	resolver?: Resolver;
} & Omit<NonNullable<Parameters<typeof getDefaultResolver>[1]>, 'client'>;

export interface KeetaFeeSponsorAnchorSponsorOptions {
	/**
	 * Use this provider; by default the first provider found is used
	 */
	providerID?: string;

	/**
	 * How long to wait for the sponsor, in milliseconds: a finite number
	 * above 0. Default 30 000.
	 */
	timeoutMs?: number;

	/**
	 * Publish the same blocks self-paid when the sponsor refuses, or does
	 * not answer in time. The self-paid publish uses the `UserClient`
	 * given to the constructor as it is configured, including its fee
	 * options.
	 */
	fallbackToSelfPay?: boolean;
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

const DEFAULT_TIMEOUT_MS = 30_000;

const CHECK_AND_RECOVER_GUIDANCE = 'Check with getVoteStaple(blockHash) for one of the blocks. If they are not published, userClient.recover(true) publishes the pending blocks self-paid; ' +
	'a lock left by temporary votes also ends by itself after 5 minutes, a lock left by permanent votes does not.';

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
 * The sponsor's answer did not arrive in time and the blocks could not be
 * shown to be published; or a self-paid publish after a refusal or a
 * timeout could not be shown to have happened.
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

		this.#userClient = userClient;
		this.#signer = signer.assertAccount();
		this.#logger = config.logger;
		this.resolver = config.resolver ?? getDefaultResolver(userClient, config);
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
	 * Publish the submitted blocks, paid by the caller. If that publish
	 * fails, the blocks may already be on the ledger (published by the
	 * sponsor, or by an earlier attempt): that is checked before giving up.
	 */
	async #publishSelfPaid(snapshot: readonly string[]): Promise<KeetaFeeSponsorAnchorSponsorResult> {
		let transmitError: unknown;
		try {
			const result = await this.#userClient.transmit(parseBlocks(snapshot));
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
	 * The refusal in an answer body, or `null` when the body is not exactly
	 * a refusal. A refusal may lead to a self-paid publish, so it is
	 * read from the body's own properties, without the shared error
	 * class lookup.
	 */
	async #refusalOf(responseJSON: unknown): Promise<InstanceType<typeof Errors.Refused> | null> {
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

		if (own('ok') !== false || own('name') !== Errors.Refused.name || own('published') !== false || !isKeetaFeeSponsorAnchorRefusedReason(own('reason'))) {
			return(null);
		}

		try {
			return(await Errors.Refused.fromJSON(body));
		} catch (error) {
			this.#logger?.debug('FeeSponsorAnchor', 'A refusal-shaped answer did not parse:', error);
			return(null);
		}
	}

	async #unexpectedAnswer(status: number, responseJSON: unknown): Promise<Error> {
		let parsed: KeetaAnchorError | undefined;
		try {
			parsed = await KeetaAnchorError.fromJSON(responseJSON);
		} catch {
			parsed = undefined;
		}

		/*
		 * Pass on a real error of this library, but never a refusal: a
		 * refusal that does not come with its status is not trusted as one.
		 * A server error always gets the message that says the blocks may
		 * be published or the account locked.
		 */
		if (status < 500 && parsed instanceof KeetaAnchorError && !Errors.Refused.isInstance(parsed)) {
			return(parsed);
		}

		return(unexpectedAnswerError(status, undefined, parsed ?? responseJSON));
	}

	/**
	 * The sponsor gave no answer in time: report an unknown outcome, or
	 * publish self-paid when the caller asked for that
	 */
	async #noAnswer(snapshot: readonly string[], fallbackToSelfPay: boolean | undefined, cause: unknown): Promise<KeetaFeeSponsorAnchorSponsorResult> {
		if (fallbackToSelfPay !== true) {
			throw(new KeetaFeeSponsorAnchorOutcomeUnknownError(undefined, { cause }));
		}

		this.#logger?.debug('FeeSponsorAnchor', 'The sponsor did not answer in time, publishing self-paid');
		return(await this.#publishSelfPaid(snapshot));
	}

	/**
	 * Have a sponsor publish the caller's blocks and pay their fee.
	 *
	 * The blocks are encoded once; every later step (signing, the
	 * fallback, the result) works from that encoding.
	 *
	 * A refusal rejects with `Errors.Refused`, and a sponsor that does not
	 * answer in time with {@link KeetaFeeSponsorAnchorOutcomeUnknownError};
	 * with `fallbackToSelfPay` both publish the same blocks self-paid
	 * instead. Every other failure rejects and never falls back. This
	 * client never calls `recover` by itself.
	 */
	async sponsor(input: UserClientBuilder | KeetaNetBlock[], options: KeetaFeeSponsorAnchorSponsorOptions = {}): Promise<KeetaFeeSponsorAnchorSponsorResult> {
		const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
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

		const url = await this.#getSponsorURL(options.providerID);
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
				throw(error);
			}

			return(await this.#noAnswer(snapshot, options.fallbackToSelfPay, error));
		}

		const status = response.status;
		let responseJSON: unknown;
		try {
			responseJSON = await response.json();
		} catch (bodyError) {
			if (signal.aborted) {
				/*
				 * The status arrived but the body did not. Only a 200 may
				 * still mean the blocks were published; any other known
				 * status is not "no answer" and never leads to a fallback.
				 */
				if (status === 200) {
					return(await this.#noAnswer(snapshot, options.fallbackToSelfPay, bodyError));
				}

				throw(unexpectedAnswerError(status, 'its body did not arrive in time', bodyError));
			}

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

		if (status === 403) {
			const refusal = await this.#refusalOf(responseJSON);
			if (refusal !== null) {
				if (options.fallbackToSelfPay !== true) {
					throw(refusal);
				}

				this.#logger?.debug('FeeSponsorAnchor', 'The sponsor refused, publishing self-paid:', refusal.reason);
				return(await this.#publishSelfPaid(snapshot));
			}
		}

		throw(await this.#unexpectedAnswer(status, responseJSON));
	}
}

export default KeetaFeeSponsorAnchorClient;
