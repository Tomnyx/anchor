import type { lib as KeetaNetLib } from '@keetanetwork/keetanet-client';
import type { HTTPSignedField } from '../../lib/http-server/common.js';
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

export const Errors: {
	Refused: typeof KeetaFeeSponsorAnchorRefusedError;
} = {
	Refused: KeetaFeeSponsorAnchorRefusedError
};
