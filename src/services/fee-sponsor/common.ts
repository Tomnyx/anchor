import type { lib as KeetaNetLib } from '@keetanetwork/keetanet-client';
import type { TokenAddress } from '@keetanetwork/keetanet-client/lib/account.js';
import type { HTTPSignedField } from '../../lib/http-server/common.js';
import type { LogLevel } from '../../lib/log/index.ts';
import type { Signable } from '../../lib/utils/signing.js';
import { KeetaAnchorUserError } from '../../lib/error.js';
// Explicit named re-exports so bundlers can drop unused validators. The
// server-only request validator lives in common.server.generated.ts.
export {
	isKeetaFeeSponsorAnchorSponsorResponseJSON
} from './common.generated.js';

export type KeetaNetAccount = InstanceType<typeof KeetaNetLib.Account>;
export type KeetaNetBlock = InstanceType<typeof KeetaNetLib.Block>;

/**
 * Body of `POST /api/sponsor`.
 *
 * `blocks` holds the caller's signed blocks, each as the base64 of
 * `block.toBytes()`, in the order they are to be published.
 */
export interface KeetaFeeSponsorAnchorSponsorRequestJSON {
	account: string;
	blocks: string[];
	signed: HTTPSignedField;
}

/**
 * Answer of a sponsored publish. A 200 always means the staple was
 * published; every other outcome is an error.
 *
 * `blocksHash` is the stable identifier of the published staple (the
 * same for every set of votes on it), and `feeAccount` the account that
 * paid the fee, or `null` when the network asked no fee.
 */
export interface KeetaFeeSponsorAnchorSponsorResponseJSON {
	ok: true;
	published: true;
	blocksHash: string;
	feeAccount: string | null;
}

/* Namespace for the data a fee sponsor request signs */
const feeSponsorNamespace = '6aa989c6-e930-42da-91df-520a21211443';

export interface KeetaFeeSponsorAnchorSponsorSignablePayload {
	account: KeetaNetAccount;
	/** Hashes of the blocks, in request order */
	blockHashes: string[];
}

export function getFeeSponsorSponsorSignable(payload: KeetaFeeSponsorAnchorSponsorSignablePayload): Signable {
	return([
		feeSponsorNamespace,
		'SPONSOR',
		payload.account.publicKeyString.get(),
		...payload.blockHashes
	]);
}

/**
 * One fee alternative offered by a representative
 */
export interface QuotedFeeAlternative {
	amount: bigint;
	token?: TokenAddress | undefined;
}

/**
 * The part of a vote quote that names its fee
 */
export interface QuotedFee {
	fee?: QuotedFeeAlternative | QuotedFeeAlternative[] | undefined;
}

/**
 * The fee alternatives of a quote, or `undefined` when it asks no fee
 * (the rule the fee block builder uses)
 */
export function requiredQuotedFees(quote: QuotedFee): QuotedFeeAlternative[] | undefined {
	let fees: QuotedFeeAlternative[] = [];
	if (Array.isArray(quote.fee)) {
		fees = quote.fee;
	} else if (quote.fee !== undefined) {
		fees = [quote.fee];
	}

	if (fees.length === 0 || fees.some(function(fee) {
		return(fee.amount === 0n);
	})) {
		return(undefined);
	}

	return(fees);
}

export type KeetaFeeSponsorAnchorRefusedReason = 'not-sponsored' | 'fee-over-budget';

const refusedReasons: readonly KeetaFeeSponsorAnchorRefusedReason[] = [ 'not-sponsored', 'fee-over-budget' ];

export function isKeetaFeeSponsorAnchorRefusedReason(input: unknown): input is KeetaFeeSponsorAnchorRefusedReason {
	return(refusedReasons.some(function(reason) {
		return(reason === input);
	}));
}

interface KeetaFeeSponsorAnchorRefusedErrorProperties {
	reason: KeetaFeeSponsorAnchorRefusedReason;
}

type KeetaFeeSponsorAnchorRefusedErrorJSON = ReturnType<KeetaAnchorUserError['toJSON']> & KeetaFeeSponsorAnchorRefusedErrorProperties & { published: false };

/**
 * The sponsor will not pay for this request. It is raised before any vote
 * is requested, so nothing was published and the caller's account holds
 * no vote: the caller may publish the same blocks itself.
 */
class KeetaFeeSponsorAnchorRefusedError extends KeetaAnchorUserError implements KeetaFeeSponsorAnchorRefusedErrorProperties {
	static override readonly name: string = 'KeetaFeeSponsorAnchorRefusedError';
	private readonly KeetaFeeSponsorAnchorRefusedErrorObjectTypeID!: string;
	private static readonly KeetaFeeSponsorAnchorRefusedErrorObjectTypeID = 'fa9ff5c8-27e2-48df-817d-c9e3dc72d215';
	override readonly logLevel = 'INFO';
	readonly reason: KeetaFeeSponsorAnchorRefusedReason;

	constructor(properties: KeetaFeeSponsorAnchorRefusedErrorProperties, message?: string) {
		super(message ?? KeetaFeeSponsorAnchorRefusedError.defaultMessage(properties.reason));
		this.statusCode = 403;

		Object.defineProperty(this, 'KeetaFeeSponsorAnchorRefusedErrorObjectTypeID', {
			value: KeetaFeeSponsorAnchorRefusedError.KeetaFeeSponsorAnchorRefusedErrorObjectTypeID,
			enumerable: false
		});

		this.reason = properties.reason;
	}

	private static defaultMessage(reason: KeetaFeeSponsorAnchorRefusedReason): string {
		if (reason === 'not-sponsored') {
			return('The sponsor does not pay the fee for this request');
		}

		return('The fee for this request is above the sponsor budget');
	}

	static isInstance(input: unknown): input is KeetaFeeSponsorAnchorRefusedError {
		return(this.hasPropWithValue(input, 'KeetaFeeSponsorAnchorRefusedErrorObjectTypeID', KeetaFeeSponsorAnchorRefusedError.KeetaFeeSponsorAnchorRefusedErrorObjectTypeID));
	}

	toJSON(): KeetaFeeSponsorAnchorRefusedErrorJSON {
		return({
			...super.toJSON(),
			reason: this.reason,
			published: false
		});
	}

	static async fromJSON(input: unknown): Promise<KeetaFeeSponsorAnchorRefusedError> {
		const { message, other } = this.extractErrorProperties(input, this);

		if (!('reason' in other) || !isKeetaFeeSponsorAnchorRefusedReason(other.reason)) {
			throw(new Error('Invalid KeetaFeeSponsorAnchorRefusedError JSON object: missing or unknown reason'));
		}

		/* A refusal always states that nothing was published */
		if (!('published' in other) || other.published !== false) {
			throw(new Error('Invalid KeetaFeeSponsorAnchorRefusedError JSON object: published must be false'));
		}

		const error = new this({ reason: other.reason }, message);
		error.restoreFromJSON(other);
		return(error);
	}
}

export type KeetaFeeSponsorAnchorUnavailableReason = 'no-payer' | 'busy' | 'internal-error';

const unavailableReasons: readonly KeetaFeeSponsorAnchorUnavailableReason[] = [ 'no-payer', 'busy', 'internal-error' ];

export function isKeetaFeeSponsorAnchorUnavailableReason(input: unknown): input is KeetaFeeSponsorAnchorUnavailableReason {
	return(unavailableReasons.some(function(reason) {
		return(reason === input);
	}));
}

interface KeetaFeeSponsorAnchorUnavailableErrorProperties {
	reason: KeetaFeeSponsorAnchorUnavailableReason;
}

type KeetaFeeSponsorAnchorUnavailableErrorJSON = ReturnType<KeetaAnchorUserError['toJSON']> & KeetaFeeSponsorAnchorUnavailableErrorProperties & { published: false };

/**
 * The sponsor cannot handle this request right now: no payer can pay the
 * fee (`no-payer`), it is too busy (`busy`), or something failed before
 * the publish step (`internal-error`). This request never entered the
 * publish step, so the sponsor asked no vote for it and the caller's
 * account holds no vote from it: the caller may try again later or
 * publish the same blocks itself.
 *
 * {@link Errors.Refused} (403) is for the sponsor's decisions (policy,
 * budget); this error (503) is for conditions. A restored error always
 * has status 503 and is retryable, whatever the body says.
 */
class KeetaFeeSponsorAnchorUnavailableError extends KeetaAnchorUserError implements KeetaFeeSponsorAnchorUnavailableErrorProperties {
	static override readonly name: string = 'KeetaFeeSponsorAnchorUnavailableError';
	private readonly KeetaFeeSponsorAnchorUnavailableErrorObjectTypeID!: string;
	private static readonly KeetaFeeSponsorAnchorUnavailableErrorObjectTypeID = '1317e8f2-fffe-44df-b63e-fd8d99ab01ca';
	override readonly logLevel: LogLevel;
	readonly reason: KeetaFeeSponsorAnchorUnavailableReason;

	constructor(properties: KeetaFeeSponsorAnchorUnavailableErrorProperties) {
		super(KeetaFeeSponsorAnchorUnavailableError.defaultMessage(properties.reason));
		this.statusCode = 503;
		this.retryable = true;

		Object.defineProperty(this, 'KeetaFeeSponsorAnchorUnavailableErrorObjectTypeID', {
			value: KeetaFeeSponsorAnchorUnavailableError.KeetaFeeSponsorAnchorUnavailableErrorObjectTypeID,
			enumerable: false
		});

		this.reason = properties.reason;
		this.logLevel = properties.reason === 'busy' ? 'WARN' : 'ERROR';
	}

	/* Fixed messages: nothing of the cause reaches the caller */
	private static defaultMessage(reason: KeetaFeeSponsorAnchorUnavailableReason): string {
		switch (reason) {
			case 'no-payer':
				return('The sponsor has no payer that can pay the fee for this request right now');
			case 'busy':
				return('The sponsor is busy and did not start this request');
			case 'internal-error':
				return('The sponsor could not handle this request');
		}
	}

	static isInstance(input: unknown): input is KeetaFeeSponsorAnchorUnavailableError {
		return(this.hasPropWithValue(input, 'KeetaFeeSponsorAnchorUnavailableErrorObjectTypeID', KeetaFeeSponsorAnchorUnavailableError.KeetaFeeSponsorAnchorUnavailableErrorObjectTypeID));
	}

	toJSON(): KeetaFeeSponsorAnchorUnavailableErrorJSON {
		return({
			...super.toJSON(),
			reason: this.reason,
			published: false
		});
	}

	static async fromJSON(input: unknown): Promise<KeetaFeeSponsorAnchorUnavailableError> {
		const { other } = this.extractErrorProperties(input, this);

		if (!('reason' in other) || !isKeetaFeeSponsorAnchorUnavailableReason(other.reason)) {
			throw(new Error('Invalid KeetaFeeSponsorAnchorUnavailableError JSON object: missing or unknown reason'));
		}

		/* This answer always states that nothing was published */
		if (!('published' in other) || other.published !== false) {
			throw(new Error('Invalid KeetaFeeSponsorAnchorUnavailableError JSON object: published must be false'));
		}

		/*
		 * The status and the retry flag are not taken from the body: this
		 * error is always a 503 that may be retried
		 */
		return(new this({ reason: other.reason }));
	}
}

export const Errors: {
	Refused: typeof KeetaFeeSponsorAnchorRefusedError;
	Unavailable: typeof KeetaFeeSponsorAnchorUnavailableError;
} = {
	Refused: KeetaFeeSponsorAnchorRefusedError,
	Unavailable: KeetaFeeSponsorAnchorUnavailableError
};
