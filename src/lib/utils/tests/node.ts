import { afterEach } from 'vitest';
import * as KeetaNetClient from '@keetanetwork/keetanet-client';
import type { TokenAddress } from '@keetanetwork/keetanet-client/lib/account.js';
import { createTestNode } from '@keetanetwork/keetanet-node/dist/lib/utils/helper_testing.js';
import * as KeetaNetNode from '@keetanetwork/keetanet-node/dist/client';
import { assert } from 'typia';
import Resolver from '../../resolver.js';

const toCleanup: (() => Promise<void>)[] = [];
afterEach(async function() {
	await Promise.all(toCleanup.splice(0).map(async function(code) {
		await code();
	}));
});

type CreateNodeAndClientResponse = {
	node: InstanceType<typeof KeetaNetNode.lib.Node>;
	client: InstanceType<typeof KeetaNetClient.Client>;
	userClient?: InstanceType<typeof KeetaNetClient.UserClient>;
	give(account: InstanceType<typeof KeetaNetClient.lib.Account>, amount: bigint): Promise<void>;
	fees: {
		disable: () => void;
		enable: () => void;
		setAmount: (amount: bigint) => void;
		/**
		 * Ask the fee as these alternatives instead of `{ amount }`.
		 * `undefined` switches back.
		 */
		setAlternatives: (alternatives: { amount: bigint; token?: TokenAddress; }[] | undefined) => void;
		addFeeFreeAccount: (account: InstanceType<typeof KeetaNetClient.lib.Account>) => void;
	};
	destroy: () => Promise<void>;
	[Symbol.asyncDispose]: () => Promise<void>;
};

type NodeLedgerConfig = NonNullable<NonNullable<Parameters<typeof createTestNode>[1]>['ledger']>;
type NodeFeeResult = ReturnType<NonNullable<NodeLedgerConfig['computeFeeFromBlocks']>>;
type KeetaNetClientGenericAccount =NonNullable<ConstructorParameters<typeof KeetaNetClient.UserClient>[0]['signer']>;
type KeetaNetClientSeed = Parameters<typeof KeetaNetClient.lib.Account.fromSeed>[0];

/**
 * Create a KeetaNet Node instance as well as a client which can be used to
 * interact with the network.
 */
export async function createNodeAndClient(userAccount: KeetaNetClientGenericAccount, repAccountSeed?: KeetaNetClientSeed): Promise<Omit<CreateNodeAndClientResponse, 'userClient'> & Required<Pick<CreateNodeAndClientResponse, 'userClient'>>>;
export async function createNodeAndClient(userAccount?: KeetaNetClientGenericAccount, repAccountSeed?: KeetaNetClientSeed): Promise<CreateNodeAndClientResponse>;
export async function createNodeAndClient(userAccount?: KeetaNetClientGenericAccount, repAccountSeed?: KeetaNetClientSeed): Promise<CreateNodeAndClientResponse> {
	if (repAccountSeed === undefined) {
		repAccountSeed = KeetaNetClient.lib.Account.generateRandomSeed({ asString: true });
	}

	const TestRepAccountNode = KeetaNetNode.lib.Account.fromSeed(repAccountSeed, 0);
	const TestRepAccountClient = KeetaNetClient.lib.Account.fromSeed(repAccountSeed, 0);

	const feeFreeAccounts = new Set();
	/**
	 * Start out with fees disabled so we can initialize the network
	 */
	let feesEnabled = false;
	let feeAmount = 1n;
	let feeAlternatives: { amount: bigint; token?: TokenAddress; }[] | undefined;

	const testNode = await createTestNode(TestRepAccountNode, {
		/*
		 * This does not work because it generates a Serial Number
		 * of 0, but does not tell the Ledger, so the next vote
		 * attempt will fail since it is a duplicate
		 */
		createInitialVoteStaple: false,
		nodeConfig: {
			nodeAlias: 'TEST'
		},
		ledger: {
			computeFeeFromBlocks: function(_ignore_ledger, blocks, _ignore_effects) {
				if (!feesEnabled) {
					return(null);
				}
				for (const block of blocks) {
					const pubKey = block.account.publicKeyString.get();
					if (feeFreeAccounts.has(pubKey)) {
						return(null);
					}
				}

				if (feeAlternatives !== undefined) {
					/*
					 * The node package carries its own copy of the client
					 * library, so its TokenAddress is a different type for
					 * the compiler. At run time both are the same account.
					 */
					// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
					return(feeAlternatives as unknown as NodeFeeResult);
				}

				return({
					amount: feeAmount
				});
			}
		}
	});

	const endpoints = assert<Required<NonNullable<typeof testNode.config.endpoints>>>(testNode.config.endpoints);

	const testClient = new KeetaNetClient.Client([{
		endpoints: endpoints,
		key: TestRepAccountClient
	}]);

	toCleanup.push(async function() {
		await testNode.stop();
	});

	{
		const baseTokenInfo = {
			name: 'KeetaNet Test Token',
			currencyCode: 'KTA',
			decimalPlaces: 9
		};
		/*
		 * Because "createInitialVoteStaple" is broken, we need to
		 * manually initialize the chain
		 */
		const { networkAddress } = KeetaNetClient.lib.Account.generateBaseAddresses(testNode.config.network);

		const itaUserClient = new KeetaNetClient.UserClient({
			client: testClient,
			network: testNode.config.network,
			networkAlias: testNode.config.networkAlias,
			signer: TestRepAccountClient,
			usePublishAid: false
		});
		await itaUserClient.initializeNetwork({
			addSupplyAmount: 10_000_000_000_000n,
			delegateTo: TestRepAccountClient,
			/* XXX: This is broken too, so we need to set it to a high number */
			voteSerial: BigInt('999999999999999999'),
			baseTokenInfo
		}, {
			account: TestRepAccountClient,
			usePublishAid: false
		});

		// TODO - move this to generateInitialVoteStaple in Node
		await itaUserClient.setInfo({
			name: 'KEETANET',
			description: 'Network Address For KeetaNet',
			metadata: '',
			defaultPermission: new KeetaNetClient.lib.Permissions(['TOKEN_ADMIN_CREATE', 'STORAGE_CREATE', 'ACCESS'])
		}, { account: networkAddress });

		/*
		 * Give the user account some KTA to start with, to pay fees
		 */
		if (userAccount) {
			await itaUserClient.send(userAccount, 100n, itaUserClient.baseToken, undefined, {
				account: TestRepAccountClient
			});
		}
	}

	let userClient;
	if (userAccount) {
		userClient = new KeetaNetClient.UserClient({
			client: testClient,
			network: testNode.config.network,
			networkAlias: testNode.config.networkAlias,
			signer: userAccount,
			usePublishAid: false
		});
	}

	const retval: CreateNodeAndClientResponse = {
		node: testNode,
		client: testClient,
		fees: {
			disable: function() {
				feesEnabled = false;
			},
			enable: function() {
				feesEnabled = true;
			},
			setAmount: function(amount) {
				feeAmount = amount;
			},
			setAlternatives: function(alternatives) {
				if (alternatives !== undefined && alternatives.length === 0) {
					throw(new Error('At least one fee alternative is required'));
				}

				feeAlternatives = alternatives === undefined ? undefined : [...alternatives];
			},
			addFeeFreeAccount: function(account) {
				feeFreeAccounts.add(account.publicKeyString.get());
			}
		},
		give: async function(account, amount) {
			const tmpClient = new KeetaNetClient.UserClient({
				client: testClient,
				network: testNode.config.network,
				networkAlias: testNode.config.networkAlias,
				signer: TestRepAccountClient,
				account: TestRepAccountClient,
				usePublishAid: false
			});
			await tmpClient.send(account, amount, tmpClient.baseToken);
		},
		destroy: async function() {
			await testNode.stop();
		},
		[Symbol.asyncDispose]: async function() {
			await testNode.stop();
		}
	};

	if (userClient) {
		retval.userClient = userClient;
	}

	/**
	 * Re-enable fees
	 */
	feesEnabled = true;

	return(retval);
}

/**
 * Helper to set resolver metadata on an account.
 * This is useful for tests that need to set up service metadata for the resolver.
 */
export async function setResolverInfo(
	account: KeetaNetClientGenericAccount,
	userClient: InstanceType<typeof KeetaNetClient.UserClient>,
	value: Parameters<typeof Resolver.Metadata.formatMetadata>[0]
): Promise<void> {
	const accountUserClient = new KeetaNetClient.UserClient({
		client: userClient.client,
		signer: account,
		usePublishAid: false,
		network: userClient.network,
		networkAlias: 'test'
	});

	await accountUserClient.setInfo({
		name: '',
		description: '',
		metadata: Resolver.Metadata.formatMetadata(value)
	});
}

/**
 * Make a second token on the test network, with fees switched off. The
 * user client of the environment holds its supply.
 */
export async function newToken(env: Pick<CreateNodeAndClientResponse, 'fees'> & { userClient: InstanceType<typeof KeetaNetClient.UserClient>; }): Promise<TokenAddress> {
	const issuer = env.userClient;
	env.fees.disable();
	try {
		const { account: token } = await issuer.generateIdentifier(KeetaNetClient.lib.Account.AccountKeyAlgorithm.TOKEN);
		if (!token.isToken()) {
			throw(new Error('internal error: the identifier is not a token'));
		}

		await issuer.setInfo({
			name: '',
			description: '',
			metadata: '',
			defaultPermission: new KeetaNetClient.lib.Permissions(['ACCESS'])
		}, { account: token });
		await issuer.modTokenSupplyAndBalance(1_000_000n, token);

		return(token);
	} finally {
		env.fees.enable();
	}
}

/**
 * Hand out some of a token made by newToken, with fees switched off
 */
export async function giveToken(env: Pick<CreateNodeAndClientResponse, 'fees'> & { userClient: InstanceType<typeof KeetaNetClient.UserClient>; }, token: TokenAddress, to: InstanceType<typeof KeetaNetClient.lib.Account>, amount: bigint): Promise<void> {
	env.fees.disable();
	try {
		await env.userClient.send(to, amount, token);
	} finally {
		env.fees.enable();
	}
}
